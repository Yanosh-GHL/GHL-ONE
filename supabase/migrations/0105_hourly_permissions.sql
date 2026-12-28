-- 0105 — Hourly permissions: request time away for specific hours (e.g. 14:00–16:00),
-- manager approval (HR view-only), attendance exception integration, notifications, and pay summary.

-- ───────────────────────────────────────────────────────────────────────────────────── 1. table & indexes
create table if not exists public.hourly_permissions (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references public.organizations(id) on delete cascade,
  user_id          uuid not null references public.profiles(id) on delete cascade,
  manager_id       uuid references public.profiles(id) on delete set null,
  day              date not null,
  start_time       time not null,
  end_time         time not null,
  duration_minutes int  not null check (duration_minutes > 0),
  reason           text not null check (length(trim(reason)) >= 5),
  status           text not null default 'pending' check (status in ('pending','approved','rejected','cancelled')),
  decision_note    text,
  decided_by       uuid references public.profiles(id) on delete set null,
  decided_at       timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint hourly_permissions_time_order check (end_time > start_time)
);

create index if not exists idx_hourly_permissions_org_day on public.hourly_permissions (org_id, day);
create index if not exists idx_hourly_permissions_user_day on public.hourly_permissions (user_id, day);
create index if not exists idx_hourly_permissions_mgr_status on public.hourly_permissions (manager_id, status);

alter table public.hourly_permissions enable row level security;

-- ───────────────────────────────────────────────────────────────────────────────────── 2. settings defaults
create or replace function public.attendance_settings()
 returns jsonb
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select jsonb_build_object(
    'grace_minutes', 15, 'not_in_alert_minutes', 45, 'checkout_reminder_minutes', 15, 'auto_checkout', true,
    'auto_checkout_after_minutes', 240, 'short_day_minutes', 360, 'early_leave_minutes', 30, 'max_break_minutes_day', 75,
    'break_alert_manager_multiplier', 2, 'daily_summary', true, 'weekly_summary', true, 'idle_hours', 3,
    'employee_alerts', true, 'show_location_to', 'self_hr', 'access_events_retention_days', 180,
    'checkout_followup_minutes', 60, 'checkout_max_followups', 3, 'checkout_final_notice_minutes', 30,
    'overtime_min_minutes', 15,
    'permission_max_per_day', 2, 'permission_max_minutes_day', 180, 'permission_max_minutes_month', 360,
    'permission_policy', 'paid')
  || coalesce((select settings->'attendance' from organizations where id = current_org()), '{}'::jsonb)
$function$;

create or replace function public.attendance_org_settings(p_org uuid)
 returns jsonb
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select jsonb_build_object(
    'checkout_reminder_minutes', 15, 'checkout_followup_minutes', 60, 'checkout_max_followups', 3,
    'checkout_final_notice_minutes', 30, 'auto_checkout', true, 'auto_checkout_after_minutes', 240,
    'employee_alerts', true, 'overtime_min_minutes', 15,
    'overtime_from', to_char(coalesce((o.created_at at time zone 'Asia/Kolkata')::date, date '2026-12-15'), 'YYYY-MM-DD'),
    'permission_max_per_day', 2, 'permission_max_minutes_day', 180, 'permission_max_minutes_month', 360,
    'permission_policy', 'paid')
  || coalesce(o.settings->'attendance', '{}'::jsonb)
  from organizations o where o.id = p_org
$function$;

-- ───────────────────────────────────────────────────────────────────────────────────── 3. RLS policies
drop policy if exists hp_select on public.hourly_permissions;
create policy hp_select on public.hourly_permissions for select to authenticated
  using (
    org_id = current_org()
    and (
      user_id = auth.uid()
      or manager_id = auth.uid()
      or is_manager_of(user_id)
      or is_manager_plus()
      or is_hr()
      or has_admin_perm('hr.manage')
      or has_admin_perm('attendance.manage')
    )
  );

drop policy if exists hp_insert on public.hourly_permissions;
create policy hp_insert on public.hourly_permissions for insert to authenticated
  with check (org_id = current_org() and user_id = auth.uid());

drop policy if exists hp_update on public.hourly_permissions;
create policy hp_update on public.hourly_permissions for update to authenticated
  using (
    org_id = current_org()
    and (
      user_id = auth.uid()
      or manager_id = auth.uid()
      or is_manager_of(user_id)
      or is_manager_plus()
    )
  );

-- ───────────────────────────────────────────────────────────────────────────────────── 4. triggers (validation, decisions, notifications)
create or replace function public.hourly_permission_before_change() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  cfg jsonb;
  wdays int[];
  max_cnt int;
  max_day_mins int;
  cur_cnt int;
  cur_mins int;
begin
  if tg_op = 'INSERT' then
    new.manager_id := coalesce(new.manager_id, (select manager_id from profiles where id = new.user_id));
    new.duration_minutes := round(extract(epoch from (new.end_time - new.start_time)) / 60)::int;
    if new.duration_minutes <= 0 then
      raise exception 'End time must be after start time.';
    end if;

    select coalesce(sh.days, '{1,2,3,4,5,6}'::int[]) into wdays
      from profiles p left join shifts sh on sh.id = p.shift_id where p.id = new.user_id;
    if not (extract(isodow from new.day)::int = any(coalesce(wdays, '{1,2,3,4,5,6}'::int[]))) then
      raise exception 'You cannot request hourly permission on a week off.';
    end if;
    if is_company_holiday(new.org_id, new.day) then
      raise exception 'You cannot request hourly permission on a company holiday.';
    end if;
    if exists (
      select 1 from leaves l
       where l.user_id = new.user_id and l.status = 'approved' and not coalesce(l.half_day, false)
         and new.day between l.starts_on and l.ends_on
    ) then
      raise exception 'You already have an approved full-day leave on this date.';
    end if;

    if exists (
      select 1 from hourly_permissions hp
       where hp.user_id = new.user_id and hp.day = new.day and hp.status in ('pending','approved')
         and new.start_time < hp.end_time and new.end_time > hp.start_time
    ) then
      raise exception 'This overlaps with another permission request on the same day.';
    end if;

    cfg := attendance_org_settings(new.org_id);
    max_cnt := greatest(coalesce((cfg->>'permission_max_per_day')::int, 2), 1);
    max_day_mins := greatest(coalesce((cfg->>'permission_max_minutes_day')::int, 180), 30);

    select count(*), coalesce(sum(duration_minutes), 0) into cur_cnt, cur_mins
      from hourly_permissions
     where user_id = new.user_id and day = new.day and status in ('pending','approved');

    if cur_cnt >= max_cnt then
      raise exception 'Daily limit reached (% permission requests per day).', max_cnt;
    end if;
    if cur_mins + new.duration_minutes > max_day_mins then
      raise exception 'Total permission for one day cannot exceed % minutes (consider applying for a half-day leave).', max_day_mins;
    end if;
    return new;
  end if;

  new.updated_at := now();
  if new.status is distinct from old.status then
    if new.status = 'cancelled' then
      if auth.uid() is not null and auth.uid() <> old.user_id then
        raise exception 'Only the requester can withdraw a permission request.';
      end if;
      if old.status <> 'pending' then
        raise exception 'Only pending permission requests can be withdrawn.';
      end if;
    elsif new.status in ('approved','rejected') then
      if auth.uid() is not null and auth.uid() = old.user_id then
        raise exception 'You cannot decide your own permission request.';
      end if;
      if old.status <> 'pending' then
        raise exception 'This permission request has already been decided.';
      end if;
      new.decided_by := auth.uid();
      new.decided_at := now();
    end if;
  end if;
  return new;
end $$;

drop trigger if exists trg_hourly_permission_before on public.hourly_permissions;
create trigger trg_hourly_permission_before
  before insert or update on public.hourly_permissions
  for each row execute function public.hourly_permission_before_change();

create or replace function public.hourly_permission_after_change() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  who text;
  span text;
begin
  who := coalesce(person_name(new.user_id), 'An employee');
  span := to_char(new.day, 'DD Mon') || ' (' || to_char(new.start_time, 'HH24:MI') || '–' || to_char(new.end_time, 'HH24:MI') || ')';

  if tg_op = 'INSERT' then
    if new.manager_id is not null and new.manager_id <> new.user_id then
      insert into notifications (user_id, kind, priority, title, body, link, entity_type, entity_id, actor_id)
      values (new.manager_id, 'action_required'::notification_kind, 'important',
              who || ' requested hourly permission',
              span || ' — ' || trim(new.reason),
              '/leave?tab=team', 'hourly_permission', new.id, new.user_id);
    end if;
    return null;
  end if;

  if new.status is distinct from old.status then
    update notifications set read_at = now()
     where entity_type = 'hourly_permission' and entity_id = new.id and read_at is null;

    if new.status in ('approved','rejected') then
      insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
      values (new.user_id, 'information'::notification_kind,
              'Hourly permission ' || case when new.status = 'approved' then 'approved' else 'declined' end,
              span || coalesce(' — ' || nullif(trim(new.decision_note), ''), ''),
              '/leave', 'hourly_permission_decision', new.id, new.decided_by);

      if new.status = 'approved' then
        -- Inform HR (view-only, matching 0100 leaves_inform_hr)
        insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
        select distinct aa.user_id, 'information'::notification_kind,
               who || ' has approved hourly permission',
               span || ' · approved by ' || coalesce(person_name(new.decided_by), 'manager'),
               '/leave?tab=team', 'hourly_permission_hr', new.id, new.user_id
          from admin_assignments aa join admin_roles ar on ar.id = aa.admin_role_id
          join profiles p on p.id = aa.user_id
         where p.org_id = new.org_id and p.is_active
           and ('hr.manage' = any(ar.permissions) or '*' = any(ar.permissions))
           and (aa.expires_at is null or aa.expires_at > now())
           and aa.user_id <> new.user_id
           and aa.user_id <> coalesce(new.decided_by, '00000000-0000-0000-0000-000000000000'::uuid);

        perform attendance_recompute(new.user_id, new.day);
      end if;
    end if;
  end if;
  return null;
end $$;

drop trigger if exists trg_hourly_permission_after on public.hourly_permissions;
create trigger trg_hourly_permission_after
  after insert or update on public.hourly_permissions
  for each row execute function public.hourly_permission_after_change();

-- ───────────────────────────────────────────────────────────────────────────────────── 5. realtime
do $$ begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'hourly_permissions') then
    alter publication supabase_realtime add table public.hourly_permissions;
  end if;
end $$;

-- ───────────────────────────────────────────────────────────────────────────────────── 6. attendance_exceptions integration
create or replace function public.attendance_exceptions(p_from date, p_to date, p_department uuid default null::uuid)
 returns table(user_id uuid, full_name text, department_id uuid, day date, kind text, detail text, minutes integer)
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  with s as (select (attendance_settings()) as j),
  people as (select p.* from profiles p where p.org_id = current_org() and p.is_active and not p.is_external and (p_department is null or p.department_id = p_department)
              and (can_see_workforce(p.department_id) and (is_manager_plus() or has_admin_perm('attendance.manage') or is_hr() or p.department_id = current_department() or p.id = auth.uid()) or p.id = auth.uid())),
  d as (
    select a.*, p.full_name, p.department_id as dept_id,
           coalesce(sh.days, '{1,2,3,4,5,6}') as wdays, coalesce(sh.end_time, time '18:30') as end_t,
           coalesce((select (o.settings->'working_hours'->>'start')::time from organizations o where o.id = a.org_id), time '09:30') as start_t,
           coalesce((select (o.settings->'attendance'->>'grace_minutes')::int from organizations o where o.id = a.org_id), 15) as grace_m,
           (a.last_out is not null and exists (select 1 from attendance_events e where e.user_id = a.user_id and e.kind = 'clock_out' and e.source = 'auto' and e.occurred_at = a.last_out)) as auto_closed,
           (a.early_reported_at is not null and a.early_decision in ('noted','approved')) as early_ok,
           coalesce((select sum(hp.duration_minutes)::int from hourly_permissions hp where hp.user_id = a.user_id and hp.day = a.day and hp.status = 'approved'), 0) as perm_mins,
           (select min(hp.start_time) from hourly_permissions hp where hp.user_id = a.user_id and hp.day = a.day and hp.status = 'approved') as perm_start,
           (select max(hp.end_time) from hourly_permissions hp where hp.user_id = a.user_id and hp.day = a.day and hp.status = 'approved') as perm_end
      from attendance_days a join people p on p.id = a.user_id left join shifts sh on sh.id = p.shift_id
     where a.day between p_from and p_to
  )
  select * from (
    select d.user_id, d.full_name, d.dept_id, d.day, 'late', 'Arrived ' || to_char(d.first_in at time zone 'Asia/Kolkata', 'HH24:MI'),
           greatest(0, round(extract(epoch from ((d.first_in at time zone 'Asia/Kolkata')::time - (case when d.perm_start is not null and d.perm_start <= d.start_t then d.perm_end else d.start_t end))) / 60))::int
      from d where d.late and extract(isodow from d.day)::int = any(d.wdays) and not is_company_holiday(d.org_id, d.day)
       and not (d.perm_start is not null and d.perm_start <= d.start_t and (d.first_in at time zone 'Asia/Kolkata')::time <= d.perm_end + make_interval(mins => d.grace_m))
    union all
    select d.user_id, d.full_name, d.dept_id, d.day, 'early_leave',
           'Left ' || to_char(d.last_out at time zone 'Asia/Kolkata', 'HH24:MI')
             || case when d.early_reported_at is not null
                     then ' · ' || early_reason_label(d.early_reason) || coalesce(' — ' || d.early_note, '')
                          || case d.early_decision when 'pending' then ' · half-day request awaiting approval' when 'declined' then ' · half-day request declined' else '' end
                     else '' end,
           round(extract(epoch from ((case when d.perm_end is not null and d.perm_end >= d.end_t then d.perm_start else d.end_t end) - (d.last_out at time zone 'Asia/Kolkata')::time)) / 60)::int
      from d, s
     where d.last_out is not null and not d.auto_closed and not d.early_ok and coalesce(d.mode, '') <> 'half_day' and extract(isodow from d.day)::int = any(d.wdays)
       and not is_company_holiday(d.org_id, d.day)
       and (d.last_out at time zone 'Asia/Kolkata')::time < (case when d.perm_end is not null and d.perm_end >= d.end_t then d.perm_start else d.end_t end) - make_interval(mins => (s.j->>'early_leave_minutes')::int)
    union all
    select d.user_id, d.full_name, d.dept_id, d.day, 'missing_checkout',
           case when d.auto_closed then 'Closed automatically at ' || to_char(d.last_out at time zone 'Asia/Kolkata', 'HH24:MI') || case d.checkout_evidence when 'still_working' then ' — they confirmed they were still working' when 'last_activity' then ' — their last activity in the app' when 'shift_end' then ' — set to shift end (no confirmation)' else '' end else 'No check-out recorded' end, null
      from d where d.missing_checkout and (d.day < (now() at time zone 'Asia/Kolkata')::date or d.auto_closed)
    union all
    select d.user_id, d.full_name, d.dept_id, d.day, 'short_day', (d.minutes_worked / 60) || 'h ' || (d.minutes_worked % 60) || 'm worked', d.minutes_worked
      from d, s
     where d.last_out is not null and not d.auto_closed and not d.early_ok and coalesce(d.mode, '') <> 'half_day' and d.status not in ('leave','absent') and extract(isodow from d.day)::int = any(d.wdays)
       and not is_company_holiday(d.org_id, d.day)
       and (d.minutes_worked + d.perm_mins) < (s.j->>'short_day_minutes')::int
    union all
    select d.user_id, d.full_name, d.dept_id, d.day, 'excess_break', d.minutes_break || ' min on breaks', d.minutes_break
      from d, s where d.minutes_break > (s.j->>'max_break_minutes_day')::int
    union all
    select d.user_id, d.full_name, d.dept_id, d.day, 'absent',
           'Reported absent · ' || coalesce(absence_reason_label(d.absence_reason), 'no reason') || coalesce(' — ' || d.absence_note, ''), null
      from d where d.status = 'absent' and d.absence_reported_at is not null
    union all
    select p.id, p.full_name, p.department_id, g::date, 'absent', 'No attendance and no approved leave', null
      from people p cross join generate_series(p_from, least(p_to, (now() at time zone 'Asia/Kolkata')::date - 1), interval '1 day') g left join shifts sh on sh.id = p.shift_id
     where extract(isodow from g)::int = any(coalesce(sh.days, '{1,2,3,4,5,6}'))
       and not exists (select 1 from attendance_days a where a.user_id = p.id and a.day = g::date)
       and not exists (select 1 from leaves l where l.user_id = p.id and l.status = 'approved' and g::date between l.starts_on and l.ends_on)
       and not exists (select 1 from hourly_permissions hp where hp.user_id = p.id and hp.status = 'approved' and hp.day = g::date)
       and not is_company_holiday(p.org_id, g::date)
       and p.created_at < g
  ) x order by day desc, full_name
$function$;

-- ───────────────────────────────────────────────────────────────────────────────────── 7. attendance_pay_summary integration
create or replace function public.attendance_pay_summary(p_user uuid, p_from date, p_to date) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  tgt profiles%rowtype; v_today date := (now() at time zone 'Asia/Kolkata')::date; res jsonb;
  cfg jsonb; perm_mins int := 0; perm_cap int := 360; perm_policy text := 'paid'; unpaid_perm int := 0;
begin
  select * into tgt from profiles where id = p_user;
  if tgt.id is null or p_from is null or p_to is null or p_to < p_from then
    raise exception 'Choose a person and a valid date range';
  end if;
  if p_to - p_from > 366 then raise exception 'Choose a range of a year or less'; end if;
  if not coalesce(p_user = auth.uid()
       or (tgt.org_id = current_org() and (coalesce(is_hr(), false) or coalesce(has_admin_perm('attendance.manage'), false) or coalesce(is_manager_of(p_user), false))), false) then
    raise exception 'You cannot see this person''s pay summary';
  end if;

  cfg := attendance_org_settings(tgt.org_id);
  perm_cap := coalesce((cfg->>'permission_max_minutes_month')::int, 360);
  perm_policy := coalesce(cfg->>'permission_policy', 'paid');
  select coalesce(sum(duration_minutes), 0)::int into perm_mins
    from hourly_permissions
   where user_id = p_user and status = 'approved' and day between p_from and p_to;

  unpaid_perm := case
    when perm_policy = 'unpaid' then perm_mins
    when perm_policy = 'deduct_excess' then greatest(perm_mins - perm_cap, 0)
    else 0
  end;

  with sh as (select coalesce(s.days, '{1,2,3,4,5,6}'::int[]) as wdays from profiles p left join shifts s on s.id = p.shift_id where p.id = p_user),
  days as (select g::date as day from generate_series(p_from, p_to, interval '1 day') g),
  cls as (
    select d.day,
      case
        when a.user_id is not null and a.status not in ('leave','absent') then case when a.status = 'half_day' then 'half_day' else 'worked' end
        when not (extract(isodow from d.day)::int = any(coalesce((select wdays from sh limit 1), '{1,2,3,4,5,6}'::int[]))) then 'week_off'
        when exists (select 1 from company_holidays h where h.org_id = tgt.org_id and h.day = d.day) then 'holiday'
        when l.id is not null or a.status = 'leave' then case when coalesce(lt.paid, true) then 'paid_leave' else 'unpaid_leave' end
        when a.status = 'absent' then 'absent'
        when d.day < (tgt.created_at at time zone 'Asia/Kolkata')::date then 'before_joining'
        when d.day > v_today then 'upcoming'
        when d.day = v_today then 'today'
        else 'absent'
      end as k
    from days d
    left join attendance_days a on a.user_id = p_user and a.day = d.day
    left join lateral (select x.id, x.leave_type_id from leaves x where x.user_id = p_user and x.status = 'approved' and d.day between x.starts_on and x.ends_on limit 1) l on true
    left join leave_types lt on lt.id = l.leave_type_id
  )
  select jsonb_build_object(
    'user_id', p_user, 'from', p_from, 'to', p_to,
    'counts', jsonb_build_object(
      'worked', count(*) filter (where k = 'worked'), 'half_day', count(*) filter (where k = 'half_day'),
      'holiday', count(*) filter (where k = 'holiday'), 'week_off', count(*) filter (where k = 'week_off'),
      'paid_leave', count(*) filter (where k = 'paid_leave'), 'unpaid_leave', count(*) filter (where k = 'unpaid_leave'),
      'absent', count(*) filter (where k = 'absent'), 'today', count(*) filter (where k = 'today'),
      'upcoming', count(*) filter (where k = 'upcoming'), 'before_joining', count(*) filter (where k = 'before_joining')),
    'unpaid_days', count(*) filter (where k in ('absent', 'unpaid_leave')),
    'approved_permission_minutes', perm_mins,
    'unpaid_permission_minutes', unpaid_perm,
    'permission_policy', perm_policy,
    'holidays', coalesce((select jsonb_agg(jsonb_build_object('day', h.day, 'name', h.name) order by h.day)
                            from company_holidays h where h.org_id = tgt.org_id and h.day between p_from and p_to), '[]'::jsonb))
    into res from cls;

  if p_user <> auth.uid() then
    begin
      perform log_access_event('view', 'payroll', p_user, '/attendance', jsonb_build_object('from', p_from, 'to', p_to));
    exception when others then null;
    end;
  end if;
  return res;
end $$;

-- ───────────────────────────────────────────────────────────────────────────────────── 8. who's away (public to org, no private reasons)
create or replace function public.whos_away_permissions(p_from date, p_to date)
 returns table(id uuid, user_id uuid, day date, start_time time, end_time time, duration_minutes int)
 language sql
 stable security definer
 set search_path to 'public'
as $$
  select hp.id, hp.user_id, hp.day, hp.start_time, hp.end_time, hp.duration_minutes
    from public.hourly_permissions hp
   where hp.org_id = current_org()
     and hp.status = 'approved'
     and hp.day between p_from and p_to
   order by hp.day asc, hp.start_time asc;
$$;
revoke execute on function public.whos_away_permissions(date, date) from public, anon;
grant execute on function public.whos_away_permissions(date, date) to authenticated;

