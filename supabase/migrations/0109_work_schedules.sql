-- 0109 — Working hours chosen by start time, with history.
--   * The team's duration (departments.settings.schedule, default 9 hours) sets the end time.
--   * work_schedules keeps what a person's hours were from which date, so a change never re-judges
--     earlier days. A schedule is still a row in `shifts`, so everything that reads the shift follows.
--   * HR/administrators set hours directly; everyone else asks, and someone else approves.
--   * Late is judged from the person's own start (it used the company's start time for everyone).
--   * A person can no longer move their own shift_id through the API.
-- Nobody's hours and no attendance row change here.

create table if not exists public.work_schedules (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references public.organizations(id) on delete cascade,
  user_id        uuid not null references public.profiles(id) on delete cascade,
  effective_from date not null,
  start_time     time not null,
  end_time       time not null,
  applied        boolean not null default false,
  set_by         uuid references public.profiles(id) on delete set null,
  created_at     timestamptz not null default now(),
  unique (user_id, effective_from)
);

create table if not exists public.schedule_change_requests (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references public.organizations(id) on delete cascade,
  user_id        uuid not null references public.profiles(id) on delete cascade,
  start_time     time not null,
  end_time       time not null,
  effective_from date not null,
  note           text,
  status         text not null default 'pending' check (status in ('pending','approved','rejected','cancelled')),
  decided_by     uuid references public.profiles(id) on delete set null,
  decided_at     timestamptz,
  decision_note  text,
  created_at     timestamptz not null default now()
);
create unique index if not exists schedule_requests_one_pending on public.schedule_change_requests (user_id) where status = 'pending';

-- Read only through the API; every write goes through the functions below.
alter table public.work_schedules enable row level security;
alter table public.schedule_change_requests enable row level security;

create or replace function public.can_manage_schedules() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(is_hr(), false) or coalesce(is_admin(), false) or coalesce(has_admin_perm('shifts.manage'), false)
$$;

drop policy if exists ws_read on public.work_schedules;
create policy ws_read on public.work_schedules for select to authenticated
  using (org_id = current_org() and (user_id = auth.uid() or is_manager_of(user_id) or can_manage_schedules()));
drop policy if exists scr_read on public.schedule_change_requests;
create policy scr_read on public.schedule_change_requests for select to authenticated
  using (org_id = current_org() and (user_id = auth.uid() or is_manager_of(user_id) or can_manage_schedules()));

-- The hours that applied to a person on a day.
create or replace function public.work_shift_on(p_user uuid, p_day date)
returns table (start_time time, end_time time, days int[])
language sql stable security definer set search_path = public as $$
  select coalesce(w.start_time, sh.start_time, time '09:30'), coalesce(w.end_time, sh.end_time, time '18:30'), sh.days
    from profiles p
    left join shifts sh on sh.id = p.shift_id
    left join lateral (select x.start_time, x.end_time from work_schedules x
                        where x.user_id = p.id and x.effective_from <= p_day
                        order by x.effective_from desc limit 1) w on true
   where p.id = p_user
$$;

create or replace function public.schedule_rule(p_department uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('minutes', 540, 'default_start', '10:00', 'earliest', '08:00', 'latest', '11:00')
         || coalesce((select settings->'schedule' from departments where id = p_department), '{}'::jsonb)
$$;

create or replace function public.schedule_label(p_start time, p_end time) returns text
language sql immutable set search_path = public as $$
  select to_char(date '2000-01-01' + p_start, 'FMHH12:MI AM') || ' – ' || to_char(date '2000-01-01' + p_end, 'FMHH12:MI AM')
$$;

-- Checks a chosen start against the team's rule and returns the matching end.
create or replace function public.schedule_end_for(p_user uuid, p_start time) returns time
language plpgsql stable security definer set search_path = public as $$
declare rule jsonb; mins int;
begin
  rule := schedule_rule((select department_id from profiles where id = p_user));
  mins := (rule->>'minutes')::int;
  if p_start is null or extract(minute from p_start)::int not in (0, 30) then
    raise exception 'Choose a start time on the hour or half hour.';
  end if;
  if p_start < (rule->>'earliest')::time or p_start > (rule->>'latest')::time then
    raise exception 'For this team the start time must be between % and %.', rule->>'earliest', rule->>'latest';
  end if;
  if extract(epoch from p_start) / 60 + mins >= 1440 then
    raise exception 'These hours would run past midnight.';
  end if;
  return p_start + make_interval(mins => mins);
end $$;

-- Puts a schedule that has reached its date into effect.
create or replace function public.apply_work_schedule(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare w work_schedules%rowtype; p profiles%rowtype; wd int[]; sid uuid; label text;
  today date := (now() at time zone 'Asia/Kolkata')::date;
begin
  select * into w from work_schedules where id = p_id;
  if w.id is null or w.applied or w.effective_from > today then return; end if;
  select * into p from profiles where id = w.user_id;
  wd := coalesce((select days from shifts where id = p.shift_id), '{1,2,3,4,5,6}'::int[]);
  label := schedule_label(w.start_time, w.end_time);

  select s.id into sid from shifts s
   where s.org_id = w.org_id and s.active and s.start_time = w.start_time and s.end_time = w.end_time and s.days = wd
     and (s.department_id = p.department_id or (s.department_id is null and s.name in ('General', label)))
   order by (s.department_id is not null) desc, (s.name = 'General') desc limit 1;
  if sid is null then
    insert into shifts (org_id, name, kind, start_time, end_time, days)
    values (w.org_id, label, 'fixed', w.start_time, w.end_time, wd) returning id into sid;
  end if;

  perform set_config('ghl.schedule_apply', 'on', true);
  update profiles set shift_id = sid, working_hours = label where id = w.user_id;
  perform set_config('ghl.schedule_apply', '', true);
  update work_schedules set applied = true where id = w.id;
  perform attendance_recompute(w.user_id, today);
end $$;

create or replace function public.apply_due_schedules() returns int
language plpgsql security definer set search_path = public as $$
declare r record; n int := 0;
begin
  for r in select id from work_schedules
            where not applied and effective_from <= (now() at time zone 'Asia/Kolkata')::date
            order by effective_from loop
    perform apply_work_schedule(r.id);
    n := n + 1;
  end loop;
  return n;
end $$;

-- Stores a schedule, first remembering what applied before it.
create or replace function public.save_work_schedule(p_user uuid, p_start time, p_end time, p_from date) returns void
language plpgsql security definer set search_path = public as $$
declare o uuid; cur record; wid uuid;
begin
  select org_id into o from profiles where id = p_user;
  select * into cur from work_shift_on(p_user, p_from);
  if not exists (select 1 from work_schedules where user_id = p_user) then
    insert into work_schedules (org_id, user_id, effective_from, start_time, end_time, applied)
    values (o, p_user, date '2000-01-01', cur.start_time, cur.end_time, true);
  end if;
  insert into work_schedules (org_id, user_id, effective_from, start_time, end_time, set_by)
  values (o, p_user, p_from, p_start, p_end, auth.uid())
  on conflict (user_id, effective_from) do update
     set start_time = excluded.start_time, end_time = excluded.end_time, set_by = excluded.set_by, applied = false
  returning id into wid;
  perform apply_work_schedule(wid);
end $$;

create or replace function public.set_work_schedule(p_user uuid, p_start time, p_from date) returns void
language plpgsql security definer set search_path = public as $$
declare en time; today date := (now() at time zone 'Asia/Kolkata')::date;
begin
  if not can_manage_schedules() or not exists (select 1 from profiles where id = p_user and org_id = current_org()) then
    raise exception 'Only HR or an administrator can set working hours directly.';
  end if;
  if p_from is null or p_from < today then
    raise exception 'Choose today or a later date, so past attendance is not changed.';
  end if;
  en := schedule_end_for(p_user, p_start);
  perform save_work_schedule(p_user, p_start, en, p_from);
  update schedule_change_requests set status = 'cancelled' where user_id = p_user and status = 'pending';
  if p_user <> auth.uid() then
    insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
    values (p_user, 'information'::notification_kind, 'Your working hours were changed',
            schedule_label(p_start, en) || ' from ' || to_char(p_from, 'DD Mon YYYY'), '/people/' || p_user, 'work_schedule', p_user, auth.uid());
  end if;
end $$;

create or replace function public.request_schedule_change(p_start time, p_from date, p_note text default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare me profiles%rowtype; en time; rid uuid;
begin
  select * into me from profiles where id = auth.uid() and org_id = current_org() and is_active;
  if me.id is null then raise exception 'not authorised'; end if;
  if p_from is null or p_from <= (now() at time zone 'Asia/Kolkata')::date then
    raise exception 'A change can start from tomorrow at the earliest.';
  end if;
  en := schedule_end_for(me.id, p_start);
  if exists (select 1 from schedule_change_requests where user_id = me.id and status = 'pending') then
    raise exception 'You already have a request waiting. Withdraw it first.';
  end if;
  insert into schedule_change_requests (org_id, user_id, start_time, end_time, effective_from, note)
  values (me.org_id, me.id, p_start, en, p_from, nullif(trim(p_note), '')) returning id into rid;

  insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
  select a.id, 'action_required'::notification_kind, person_name(me.id) || ' asked to change working hours',
         schedule_label(p_start, en) || ' from ' || to_char(p_from, 'DD Mon YYYY'), '/people/' || me.id, 'schedule_request', rid, me.id
    from (select me.manager_id as id where me.manager_id is not null
          union
          select ur.user_id from user_roles ur join system_roles sr on sr.id = ur.system_role_id join profiles p on p.id = ur.user_id
           where sr.key = 'company_super_admin' and p.org_id = me.org_id and p.is_active) a
   where a.id <> me.id;
  return rid;
end $$;

create or replace function public.decide_schedule_change(p_id uuid, p_approve boolean, p_note text default null) returns void
language plpgsql security definer set search_path = public as $$
declare r schedule_change_requests%rowtype; starts date; today date := (now() at time zone 'Asia/Kolkata')::date;
begin
  select * into r from schedule_change_requests where id = p_id and org_id = current_org() for update;
  if r.id is null or r.user_id = auth.uid() or not (can_manage_schedules() or coalesce(is_manager_of(r.user_id), false)) then
    raise exception 'You cannot decide this request.';
  end if;
  if r.status <> 'pending' then raise exception 'This request has already been closed.'; end if;
  starts := greatest(r.effective_from, today); -- never backdated, however late the approval
  update schedule_change_requests
     set status = case when p_approve then 'approved' else 'rejected' end, decided_by = auth.uid(), decided_at = now(),
         decision_note = nullif(trim(p_note), ''), effective_from = case when p_approve then starts else effective_from end
   where id = r.id;
  if p_approve then perform save_work_schedule(r.user_id, r.start_time, r.end_time, starts); end if;
  update notifications set read_at = now() where entity_type = 'schedule_request' and entity_id = r.id and read_at is null;
  insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
  values (r.user_id, 'information'::notification_kind,
          'Working hours request ' || case when p_approve then 'approved' else 'declined' end,
          schedule_label(r.start_time, r.end_time) || coalesce(' — ' || nullif(trim(p_note), ''), ''),
          '/people/' || r.user_id, 'work_schedule', r.id, auth.uid());
end $$;

create or replace function public.cancel_schedule_request(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update schedule_change_requests set status = 'cancelled' where id = p_id and user_id = auth.uid() and status = 'pending';
  if not found then raise exception 'Only your own waiting request can be withdrawn.'; end if;
  update notifications set read_at = now() where entity_type = 'schedule_request' and entity_id = p_id and read_at is null;
end $$;

-- Everything the profile shows about one person's hours.
create or replace function public.work_schedule_info(p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare p profiles%rowtype; today date := (now() at time zone 'Asia/Kolkata')::date; cur record;
begin
  select * into p from profiles where id = p_user and org_id = current_org();
  if p.id is null or not (p_user = auth.uid() or coalesce(is_manager_of(p_user), false) or can_manage_schedules()) then
    return null;
  end if;
  select * into cur from work_shift_on(p_user, today);
  return jsonb_build_object(
    'start', to_char(date '2000-01-01' + cur.start_time, 'HH24:MI'),
    'end', to_char(date '2000-01-01' + cur.end_time, 'HH24:MI'),
    'team', coalesce((select name from departments where id = p.department_id), 'General'),
    'rule', schedule_rule(p.department_id),
    'upcoming', (select jsonb_build_object('start', w.start_time, 'end', w.end_time, 'from', w.effective_from) from work_schedules w
                  where w.user_id = p_user and w.effective_from > today order by w.effective_from limit 1),
    'pending', (select jsonb_build_object('id', r.id, 'start', r.start_time, 'end', r.end_time, 'from', r.effective_from, 'note', r.note)
                  from schedule_change_requests r where r.user_id = p_user and r.status = 'pending'),
    'can_set', can_manage_schedules(),
    'can_decide', p_user <> auth.uid() and (can_manage_schedules() or coalesce(is_manager_of(p_user), false)));
end $$;

create or replace function public.set_department_schedule(p_department uuid, p_hours numeric, p_earliest time, p_latest time, p_default time) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not can_manage_schedules() or not exists (select 1 from departments where id = p_department and org_id = current_org()) then
    raise exception 'Only HR or an administrator can set a team''s working hours.';
  end if;
  if p_hours is null or p_hours < 4 or p_hours > 12 or (p_hours * 2) <> trunc(p_hours * 2) then
    raise exception 'Hours per day must be between 4 and 12, in half hours.';
  end if;
  if p_earliest is null or p_latest is null or p_default is null or p_earliest > p_latest or p_default < p_earliest or p_default > p_latest then
    raise exception 'The default start must sit between the earliest and latest start.';
  end if;
  update departments set settings = coalesce(settings, '{}'::jsonb) || jsonb_build_object('schedule', jsonb_build_object(
      'minutes', (p_hours * 60)::int, 'earliest', to_char(date '2000-01-01' + p_earliest, 'HH24:MI'),
      'latest', to_char(date '2000-01-01' + p_latest, 'HH24:MI'), 'default_start', to_char(date '2000-01-01' + p_default, 'HH24:MI')))
   where id = p_department;
end $$;

-- A shift changed any other way (HR record, department move) is remembered the same way.
create or replace function public.profiles_record_schedule() returns trigger
language plpgsql security definer set search_path = public as $$
declare was shifts%rowtype; isnow shifts%rowtype; today date := (now() at time zone 'Asia/Kolkata')::date;
begin
  if coalesce(current_setting('ghl.schedule_apply', true), '') = 'on' then return null; end if;
  select * into was from shifts where id = old.shift_id;
  select * into isnow from shifts where id = new.shift_id;
  if was.id is null or isnow.id is null or (was.start_time, was.end_time) = (isnow.start_time, isnow.end_time) then return null; end if;
  insert into work_schedules (org_id, user_id, effective_from, start_time, end_time, applied)
  values (new.org_id, new.id, date '2000-01-01', was.start_time, was.end_time, true)
  on conflict (user_id, effective_from) do nothing;
  insert into work_schedules (org_id, user_id, effective_from, start_time, end_time, applied, set_by)
  values (new.org_id, new.id, today, isnow.start_time, isnow.end_time, true, auth.uid())
  on conflict (user_id, effective_from) do update set start_time = excluded.start_time, end_time = excluded.end_time, set_by = excluded.set_by, applied = true;
  return null;
end $$;

-- A person may not move their own shift; a department move (which re-assigns it) still works.
create or replace function public.profiles_shift_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or coalesce(current_setting('ghl.schedule_apply', true), '') = 'on' then return new; end if;
  if new.shift_id is distinct from old.shift_id and new.department_id is not distinct from old.department_id
     and not can_manage_schedules() then
    new.shift_id := old.shift_id;
  end if;
  return new;
end $$;

drop trigger if exists profiles_zz_shift_guard on public.profiles;
create trigger profiles_zz_shift_guard before update on public.profiles
  for each row execute function public.profiles_shift_guard();
drop trigger if exists profiles_record_schedule on public.profiles;
create trigger profiles_record_schedule after update on public.profiles
  for each row when (old.shift_id is distinct from new.shift_id) execute function public.profiles_record_schedule();

-- The working day's window, from the hours that applied on that day.
create or replace function public.attendance_day_window(p_user uuid, p_day date)
 returns table(shift_start timestamptz, shift_end timestamptz, next_start timestamptz, planned_minutes int, working_day boolean)
 language sql stable security definer set search_path = public
as $function$
  with s as (
    select w.start_time as st, w.end_time as en, coalesce(w.days, '{1,2,3,4,5}') as days from work_shift_on(p_user, p_day) w
  )
  select (p_day::timestamp + s.st) at time zone 'Asia/Kolkata',
         ((p_day + case when s.en <= s.st then 1 else 0 end)::timestamp + s.en) at time zone 'Asia/Kolkata',
         ((p_day + 1)::timestamp + s.st) at time zone 'Asia/Kolkata',
         (extract(epoch from (s.en - s.st))::int / 60 + case when s.en <= s.st then 1440 else 0 end),
         extract(isodow from p_day)::int = any(s.days)
    from s
$function$;

-- Permission inside the hours of the day asked for (replaces 0108's current-shift check).
create or replace function public.hourly_permission_shift_check() returns trigger
language plpgsql security definer set search_path = public as $$
declare st time; en time;
begin
  select w.start_time, w.end_time into st, en from work_shift_on(new.user_id, new.day) w;
  if st < en and (new.start_time < st or new.end_time > en) then
    raise exception 'Permission must be within your shift, % to %.',
      to_char(date '2000-01-01' + st, 'FMHH12:MI AM'), to_char(date '2000-01-01' + en, 'FMHH12:MI AM');
  end if;
  return new;
end $$;

-- Late and the exception lists, patched in place; stops if a line is not as expected.
do $migration$
declare def text; edits text[][]; i int;
begin
  def := pg_get_functiondef('public.attendance_recompute(uuid,date)'::regprocedure);
  if position($a$into wstart, grace from organizations where id = o;$a$ in def) = 0 then
    raise exception '0109: attendance_recompute is not as expected';
  end if;
  execute replace(def, $a$into wstart, grace from organizations where id = o;$a$,
    $b$into wstart, grace from organizations where id = o;
  wstart := coalesce((select w.start_time from work_shift_on(p_user, p_day) w), wstart);$b$);

  edits := array[
    [$a$coalesce(sh.end_time, time '18:30') as end_t,$a$,
     $b$(select w.end_time from work_shift_on(a.user_id, a.day) w) as end_t,$b$],
    [$a$coalesce((select (o.settings->'working_hours'->>'start')::time from organizations o where o.id = a.org_id), time '09:30') as start_t,$a$,
     $b$(select w.start_time from work_shift_on(a.user_id, a.day) w) as start_t,$b$]
  ];
  def := pg_get_functiondef('public.attendance_exceptions(date,date,uuid)'::regprocedure);
  for i in 1 .. array_length(edits, 1) loop
    if position(edits[i][1] in def) = 0 then raise exception '0109: attendance_exceptions is not as expected (edit %)', i; end if;
    def := replace(def, edits[i][1], edits[i][2]);
  end loop;
  execute def;
end
$migration$;

-- Privileges: new functions arrive executable by anon and authenticated.
revoke execute on function
  public.work_shift_on(uuid, date), public.schedule_rule(uuid), public.schedule_label(time, time), public.schedule_end_for(uuid, time),
  public.apply_work_schedule(uuid), public.apply_due_schedules(), public.save_work_schedule(uuid, time, time, date),
  public.profiles_record_schedule(), public.profiles_shift_guard(), public.hourly_permission_shift_check(),
  public.can_manage_schedules(), public.set_work_schedule(uuid, time, date), public.request_schedule_change(time, date, text),
  public.decide_schedule_change(uuid, boolean, text), public.cancel_schedule_request(uuid), public.work_schedule_info(uuid),
  public.set_department_schedule(uuid, numeric, time, time, time)
  from public, anon, authenticated;
grant execute on function
  public.can_manage_schedules(), public.set_work_schedule(uuid, time, date), public.request_schedule_change(time, date, text),
  public.decide_schedule_change(uuid, boolean, text), public.cancel_schedule_request(uuid), public.work_schedule_info(uuid),
  public.set_department_schedule(uuid, numeric, time, time, time)
  to authenticated;

-- IT & Technology keeps its 8 hour day.
update public.departments set settings = coalesce(settings, '{}'::jsonb) || '{"schedule":{"minutes":480}}'::jsonb
 where name = 'IT & Technology' and not coalesce(settings, '{}'::jsonb) ? 'schedule';

-- 00:05 IST: hours that start today take effect.
select cron.schedule('ghl_work_schedules', '35 18 * * *', 'select public.apply_due_schedules()');
