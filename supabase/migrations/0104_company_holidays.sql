-- 0104 — Company holidays: the attendance system knows when a company is closed.
--
-- THE PROBLEM. "Absent" is mostly inferred, not stored: a working day with no clock-in and no approved
-- leave. Nothing asked whether the company was open that day, so on a company-wide holiday every
-- employee became Absent, was nudged ("Forgot to check in?"), was reported to their manager, and the
-- coverage board raised alarms. Eight places re-implemented the working-day rule and none of them
-- consulted a holiday. Holidays existed only as free-form `calendar_events` rows that attendance never
-- read, and anyone lead-plus could write one.
--
-- THE APPROACH. Holidays become a table of their own, per company, and every place that infers an
-- absence asks it. NOTHING is written into attendance_days for a holiday: absence is derived, so moving
-- or removing a holiday needs no data rewrite and cannot touch a clock-in, a self-reported absence or a
-- manager's correction. A real attendance row always wins over a holiday (someone who works on a
-- holiday is recorded as having worked).
--
-- Precedence for a day with no attendance row (used everywhere, in this order):
--     week off  >  company holiday  >  approved leave  >  absent
-- (a holiday that falls on a weekly off stays "week off"; a leave spanning a holiday shows the holiday
-- on that day, because the person did not need leave for it.)
--
-- Per company: every row carries org_id and an org-scoped policy. Each company manages its own list.
-- Saturday is a working day for every company (0089, 0091); the places below that still defaulted a
-- missing shift to Monday–Friday now default to Monday–Saturday.
--
-- Also fixed here, because the same function had to change:
--   * leave days were computed in the BROWSER (Mon–Fri) and trusted by the database. The database now
--     computes them: the person's own working days (Saturday included) minus company holidays. A leave
--     made entirely of holidays/days off is refused instead of being stored as zero days. Leaves that
--     already exist keep the `days` they were stored with.
--   * attendance_daily_summary's company line counted attendance across EVERY company and sent the
--     same numbers to each company's HR. It is now scoped to the recipient's own company.
--
-- Salary: there is no payroll module in this codebase. attendance_pay_summary() is the single, honest
-- breakdown (worked / holiday / week off / paid leave / unpaid leave / absent) a payroll process can
-- read. A company holiday can never appear in `unpaid_days`.

-- ───────────────────────────────────────────────────────────────────────────────────── 1. permission
-- Refines hr.manage: whoever managed HR yesterday can manage holidays today, and a company can now
-- grant or deny holidays on their own.
insert into public.permissions (key, label, description, grp, risk, legacy_alias, module, action, position)
values ('holidays.manage', 'Holidays · manage', 'Add, change and remove the company''s holidays.', 'people', 'elevated', 'hr.manage', 'holidays', 'manage', 291)
on conflict (key) do nothing;

-- ───────────────────────────────────────────────────────────────────────────────────── 2. the table
create table if not exists company_holidays (
  id                uuid primary key default gen_random_uuid(),
  org_id            uuid not null default current_org() references organizations(id) on delete cascade,
  day               date not null check (day between date '2020-01-01' and date '2100-12-31'),
  name              text not null check (char_length(btrim(name)) between 1 and 120),
  description       text check (description is null or char_length(description) <= 500),
  calendar_event_id uuid references calendar_events(id) on delete set null,
  created_by        uuid references profiles(id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_by        uuid references profiles(id) on delete set null,
  updated_at        timestamptz not null default now(),
  unique (org_id, day)
);
comment on table company_holidays is 'One row per company holiday date. Attendance derives from it; nothing is ever written into attendance_days for a holiday.';
comment on column company_holidays.calendar_event_id is 'The mirrored calendar_events row (kind holiday) so the Calendar and Leave pages keep showing it.';

alter table company_holidays enable row level security;

-- Everyone in the company reads; only holiday managers write. The key is named in the policy text so
-- the delegation self-test can see it gates something.
drop policy if exists ch_read on company_holidays;
create policy ch_read on company_holidays for select to authenticated
  using (org_id = current_org() and is_active_member());

drop policy if exists ch_insert on company_holidays;
create policy ch_insert on company_holidays for insert to authenticated
  with check (org_id = current_org() and is_active_member()
              and (has_perm('holidays.manage') or is_hr() or has_admin_perm('attendance.manage')));

drop policy if exists ch_update on company_holidays;
create policy ch_update on company_holidays for update to authenticated
  using (org_id = current_org() and is_active_member()
         and (has_perm('holidays.manage') or is_hr() or has_admin_perm('attendance.manage')))
  with check (org_id = current_org() and is_active_member()
              and (has_perm('holidays.manage') or is_hr() or has_admin_perm('attendance.manage')));

drop policy if exists ch_delete on company_holidays;
create policy ch_delete on company_holidays for delete to authenticated
  using (org_id = current_org() and is_active_member()
         and (has_perm('holidays.manage') or is_hr() or has_admin_perm('attendance.manage')));

-- ───────────────────────────────────────────────────────────────────────────────────── 3. helpers
-- Internal: called only from SECURITY DEFINER functions. They answer for any org id they are given, so
-- (0059, 0068) nobody but the functions that need them may execute them.
create or replace function is_company_holiday(p_org uuid, p_day date) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from company_holidays h where h.org_id = p_org and h.day = p_day)
$$;

create or replace function company_holiday_name(p_org uuid, p_day date) returns text
language sql stable security definer set search_path = public as $$
  select h.name from company_holidays h where h.org_id = p_org and h.day = p_day limit 1
$$;

-- About the caller only, so it may be asked from the browser (to show or hide the controls — the
-- policies are the real control).
create or replace function can_manage_holidays() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(has_perm('holidays.manage'), false) or coalesce(is_hr(), false) or coalesce(has_admin_perm('attendance.manage'), false)
$$;

-- ───────────────────────────────────────────────────────────────────────────────────── 4. triggers
-- BEFORE: tidy the row, check the attachments, keep the calendar entry in step.
create or replace function company_holidays_before() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_start timestamptz; v_end timestamptz; v_ev uuid;
begin
  new.name := btrim(new.name);
  new.updated_at := now();
  new.updated_by := auth.uid();
  if tg_op = 'INSERT' then
    new.created_by := coalesce(new.created_by, auth.uid());
  elsif new.org_id is distinct from old.org_id then
    raise exception 'A holiday cannot move to another company';
  end if;
  if new.calendar_event_id is not null and not exists (
       select 1 from calendar_events e where e.id = new.calendar_event_id and e.org_id = new.org_id and e.kind = 'holiday') then
    raise exception 'That calendar entry is not a holiday of this company';
  end if;

  v_start := new.day::timestamp at time zone 'Asia/Kolkata';
  v_end   := (new.day + 1)::timestamp at time zone 'Asia/Kolkata';
  if tg_op = 'INSERT' then
    if new.calendar_event_id is null then
      perform set_config('ghl.holiday_mirror', new.org_id::text, true);   -- tells calendar_holiday_sync this entry is ours
      insert into calendar_events (org_id, kind, title, description, starts_at, ends_at, all_day, created_by)
      values (new.org_id, 'holiday', new.name, new.description, v_start, v_end, true, new.created_by)
      returning id into v_ev;
      perform set_config('ghl.holiday_mirror', '', true);
      new.calendar_event_id := v_ev;
    end if;
  elsif new.calendar_event_id is not null then
    -- An imported entry that spans several holidays keeps its own dates; only a one-to-one entry follows the row.
    if not exists (select 1 from company_holidays h where h.calendar_event_id = new.calendar_event_id and h.id <> new.id) then
      update calendar_events set title = new.name, description = new.description, starts_at = v_start, ends_at = v_end, all_day = true
       where id = new.calendar_event_id;
    end if;
  end if;
  return new;
end $$;

-- AFTER: audit every change; tell people only when it affects the next two weeks (the daily reminder
-- covers everything further out), so copying a whole year's holidays does not send hundreds of pings.
create or replace function company_holidays_after() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
  v_org uuid; v_id uuid; v_name text; v_old_day date; v_new_day date; v_old_name text;
  v_action text; v_title text; v_body text; v_relevant boolean := false;
begin
  if tg_op = 'DELETE' then
    v_org := old.org_id; v_id := old.id; v_name := old.name; v_old_day := old.day;
    -- the calendar entry goes with the last holiday that points at it
    delete from calendar_events e where e.id = old.calendar_event_id
       and not exists (select 1 from company_holidays h where h.calendar_event_id = old.calendar_event_id);
    -- the company itself is being deleted: nothing to audit
    if not exists (select 1 from organizations o where o.id = v_org) then return null; end if;
    v_action := 'holiday.removed';
  elsif tg_op = 'INSERT' then
    v_org := new.org_id; v_id := new.id; v_name := new.name; v_new_day := new.day;
    v_action := 'holiday.created';
  else
    v_org := new.org_id; v_id := new.id; v_name := new.name; v_old_name := old.name; v_old_day := old.day; v_new_day := new.day;
    v_action := 'holiday.changed';
  end if;

  insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary, old_value, new_value)
  values (v_org, auth.uid(), v_action, 'company_holiday', v_id,
          v_name || ' · ' || to_char(coalesce(v_new_day, v_old_day), 'DD Mon YYYY'),
          case when tg_op = 'INSERT' then null else jsonb_build_object('day', v_old_day, 'name', coalesce(v_old_name, v_name)) end,
          case when tg_op = 'DELETE' then null else jsonb_build_object('day', v_new_day, 'name', v_name) end);

  -- Notifications must never fail the save.
  begin
    v_relevant := (v_new_day is not null and v_new_day between v_today and v_today + 14 and (tg_op = 'INSERT' or v_new_day is distinct from v_old_day))
               or (v_old_day is not null and v_old_day between v_today and v_today + 14 and tg_op <> 'INSERT');
    if v_relevant then
      if tg_op = 'INSERT' then
        v_title := 'New company holiday: ' || v_name;
        v_body  := to_char(v_new_day, 'FMDay, FMDD FMMonth') || '. Attendance is not expected that day and nobody is marked absent.';
      elsif tg_op = 'DELETE' then
        v_title := 'Holiday removed: ' || v_name;
        v_body  := 'It was on ' || to_char(v_old_day, 'FMDay, FMDD FMMonth') || '. That is a normal working day.';
      else
        v_title := 'Holiday moved: ' || v_name;
        v_body  := 'Now on ' || to_char(v_new_day, 'FMDay, FMDD FMMonth') || ' (it was ' || to_char(v_old_day, 'FMDay, FMDD FMMonth') || ').';
      end if;
      insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
      select p.id, 'information', v_title, v_body, '/leave?tab=holidays', 'company_holiday', v_id, auth.uid()
        from profiles p
       where p.org_id = v_org and p.is_active and not p.is_external and p.id is distinct from auth.uid();
    end if;

    -- Somebody already on (or waiting for) leave over a new holiday date: tell them. Their stored leave
    -- days are NOT recalculated silently — that is a balance decision for HR.
    if tg_op <> 'DELETE' and v_new_day >= v_today and (tg_op = 'INSERT' or v_new_day is distinct from v_old_day) then
      insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
      select l.user_id, 'information'::notification_kind, 'Your leave overlaps a company holiday',
             to_char(v_new_day, 'FMDay, FMDD FMMonth') || ' is now a company holiday (' || v_name || '). Days already counted on your leave are not changed automatically — ask HR if your balance should be adjusted.',
             '/leave?tab=holidays', 'company_holiday_leave', v_id, auth.uid()
        from leaves l
       where l.org_id = v_org and l.status in ('approved', 'pending') and v_new_day between l.starts_on and l.ends_on
         and l.user_id is distinct from auth.uid()
       group by l.user_id;
    end if;
  exception when others then
    null;
  end;
  return null;
end $$;

drop trigger if exists company_holidays_before on company_holidays;
create trigger company_holidays_before before insert or update on company_holidays
  for each row execute function company_holidays_before();
drop trigger if exists company_holidays_after_ins on company_holidays;
create trigger company_holidays_after_ins after insert on company_holidays
  for each row execute function company_holidays_after();
drop trigger if exists company_holidays_after_upd on company_holidays;
create trigger company_holidays_after_upd after update on company_holidays
  for each row when (old.day is distinct from new.day or old.name is distinct from new.name)
  execute function company_holidays_after();
drop trigger if exists company_holidays_after_del on company_holidays;
create trigger company_holidays_after_del after delete on company_holidays
  for each row execute function company_holidays_after();

-- A holiday typed straight into the Calendar ("Add event" → Holiday) used to be a second, separate list
-- that attendance never read: the Calendar showed a holiday and employees were still marked Absent on it.
-- One list now. Only holiday managers may add a company-wide holiday entry (anybody lead-plus could
-- before, and it did nothing); when they do, it is registered as company holidays, one per date, so the
-- Calendar and attendance can never disagree. Personal and project-scoped entries are untouched, and so
-- is any write with no signed-in user (an import or migration).
create or replace function calendar_holiday_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.kind = 'holiday' and new.user_id is null and new.project_id is null and auth.uid() is not null
     and coalesce(current_setting('ghl.holiday_mirror', true), '') = ''
     and not can_manage_holidays() then
    raise exception 'Company holidays are added by HR under Leave → Holidays';
  end if;
  return new;
end $$;

create or replace function calendar_holiday_sync() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_from date; v_to date;
begin
  if new.kind <> 'holiday' or new.user_id is not null or new.project_id is not null
     or auth.uid() is null or coalesce(current_setting('ghl.holiday_mirror', true), '') <> '' then
    return null;
  end if;
  v_from := (new.starts_at at time zone 'Asia/Kolkata')::date;
  v_to   := case when new.ends_at is not null and new.ends_at > new.starts_at
                 then ((new.ends_at - interval '1 second') at time zone 'Asia/Kolkata')::date else v_from end;
  if v_to - v_from > 30 then raise exception 'A holiday can span at most 31 days at a time'; end if;
  insert into company_holidays (org_id, day, name, description, calendar_event_id)
  select new.org_id, g::date, new.title, new.description, new.id
    from generate_series(v_from, v_to, interval '1 day') g
  on conflict (org_id, day) do nothing;
  return null;
end $$;

drop trigger if exists calendar_holiday_guard on calendar_events;
create trigger calendar_holiday_guard before insert on calendar_events
  for each row when (new.kind = 'holiday') execute function calendar_holiday_guard();
drop trigger if exists calendar_holiday_sync on calendar_events;
create trigger calendar_holiday_sync after insert on calendar_events
  for each row when (new.kind = 'holiday') execute function calendar_holiday_sync();

-- Realtime: every open session hears about a new, moved or removed holiday (RLS decides who receives it).
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'company_holidays') then
    alter publication supabase_realtime add table public.company_holidays;
  end if;
end $$;

-- ───────────────────────────────────────────────────────────────────────────────────── 5. leave days
-- One rule, in one place, for the person's own working days.
create or replace function leave_days_for(p_user uuid, p_from date, p_to date, p_half boolean) returns numeric
language sql stable security definer set search_path = public as $$
  with me as (
    select p.org_id, coalesce(sh.days, '{1,2,3,4,5,6}'::int[]) as wdays
      from profiles p left join shifts sh on sh.id = p.shift_id where p.id = p_user
  )
  select case when p_half then 0.5 else (
    select count(*) from me, generate_series(p_from, p_to, interval '1 day') g
     where extract(isodow from g)::int = any(me.wdays)
       and not exists (select 1 from company_holidays h where h.org_id = me.org_id and h.day = g::date)
  ) end::numeric
$$;

-- The caller's own count — what the apply-for-leave form asks while the dates are being chosen.
create or replace function leave_days(p_from date, p_to date, p_half boolean) returns numeric
language sql stable security definer set search_path = public as $$
  select leave_days_for(auth.uid(), p_from, p_to, p_half)
$$;

-- The database decides how many days a leave is. (0103's trigger, with the INSERT branch changed.)
create or replace function leave_before_change() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.manager_id := coalesce(new.manager_id, (select manager_id from profiles where id = new.user_id));
    if new.half_day then
      new.days := coalesce(new.days, 0.5);
    else
      new.days := leave_days_for(new.user_id, new.starts_on, new.ends_on, false);
      if new.days <= 0 then
        raise exception 'Those dates are company holidays or days off — there is nothing to take leave for';
      end if;
    end if;
    return new;
  end if;
  -- Decisions belong to someone other than the requester, and never to the HR step.
  if new.manager_decision is distinct from old.manager_decision and auth.uid() is not null and auth.uid() = new.user_id then
    raise exception 'You cannot decide your own leave request';
  end if;
  new.hr_decision := old.hr_decision;
  if new.manager_decision is distinct from old.manager_decision then
    if new.manager_decision = 'approved' then
      new.status := 'approved';
    elsif new.manager_decision in ('rejected','changes_requested') then
      new.status := new.manager_decision;
    end if;
    if new.manager_decision is not null then
      new.decided_by := auth.uid(); new.decided_at := now();
    end if;
  end if;
  return new;
end $$;

-- ───────────────────────────────────────────────────────────────────────────────────── 6. exceptions
-- 0098's attendance_exceptions. Changes: a company holiday is never an inferred absence, and a person
-- who chooses to work on one is not "late", "short" or "left early" against a shift that did not apply.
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
           -- closed by the nightly job: its time is a guess, not a departure
           (a.last_out is not null and exists (select 1 from attendance_events e where e.user_id = a.user_id and e.kind = 'clock_out' and e.source = 'auto' and e.occurred_at = a.last_out)) as auto_closed,
           -- 0098: the person said why they left early and it is accounted for (noted, or the half day was approved)
           (a.early_reported_at is not null and a.early_decision in ('noted','approved')) as early_ok
      from attendance_days a join people p on p.id = a.user_id left join shifts sh on sh.id = p.shift_id
     where a.day between p_from and p_to
  )
  select * from (
    select d.user_id, d.full_name, d.dept_id, d.day, 'late', 'Arrived ' || to_char(d.first_in at time zone 'Asia/Kolkata', 'HH24:MI'),
           greatest(0, round(extract(epoch from ((d.first_in at time zone 'Asia/Kolkata')::time - d.start_t)) / 60))::int
      from d where d.late and extract(isodow from d.day)::int = any(d.wdays) and not is_company_holiday(d.org_id, d.day)
    union all
    select d.user_id, d.full_name, d.dept_id, d.day, 'early_leave',
           'Left ' || to_char(d.last_out at time zone 'Asia/Kolkata', 'HH24:MI')
             || case when d.early_reported_at is not null
                     then ' · ' || early_reason_label(d.early_reason) || coalesce(' — ' || d.early_note, '')
                          || case d.early_decision when 'pending' then ' · half-day request awaiting approval' when 'declined' then ' · half-day request declined' else '' end
                     else '' end,
           round(extract(epoch from (d.end_t - (d.last_out at time zone 'Asia/Kolkata')::time)) / 60)::int
      from d, s
     where d.last_out is not null and not d.auto_closed and not d.early_ok and coalesce(d.mode, '') <> 'half_day' and extract(isodow from d.day)::int = any(d.wdays)
       and not is_company_holiday(d.org_id, d.day)
       and (d.last_out at time zone 'Asia/Kolkata')::time < d.end_t - make_interval(mins => (s.j->>'early_leave_minutes')::int)
    union all
    select d.user_id, d.full_name, d.dept_id, d.day, 'missing_checkout',
           case when d.auto_closed then 'Closed automatically at ' || to_char(d.last_out at time zone 'Asia/Kolkata', 'HH24:MI') || case d.checkout_evidence when 'still_working' then ' — they confirmed they were still working' when 'last_activity' then ' — their last activity in the app' when 'shift_end' then ' — set to shift end (no confirmation)' else '' end else 'No check-out recorded' end, null
      from d where d.missing_checkout and (d.day < (now() at time zone 'Asia/Kolkata')::date or d.auto_closed)
    union all
    select d.user_id, d.full_name, d.dept_id, d.day, 'short_day', (d.minutes_worked / 60) || 'h ' || (d.minutes_worked % 60) || 'm worked', d.minutes_worked
      from d, s
     where d.last_out is not null and not d.auto_closed and not d.early_ok and coalesce(d.mode, '') <> 'half_day' and d.status not in ('leave','absent') and extract(isodow from d.day)::int = any(d.wdays)
       and not is_company_holiday(d.org_id, d.day)
       and d.minutes_worked < (s.j->>'short_day_minutes')::int
    union all
    select d.user_id, d.full_name, d.dept_id, d.day, 'excess_break', d.minutes_break || ' min on breaks', d.minutes_break
      from d, s where d.minutes_break > (s.j->>'max_break_minutes_day')::int
    union all
    -- 0088: an absence the person reported themselves (today included — it is already known)
    select d.user_id, d.full_name, d.dept_id, d.day, 'absent',
           'Reported absent · ' || coalesce(absence_reason_label(d.absence_reason), 'no reason') || coalesce(' — ' || d.absence_note, ''), null
      from d where d.status = 'absent' and d.absence_reported_at is not null
    union all
    -- an inferred absence: a working day of their shift, before today, no row, no approved leave —
    -- and (0104) the company was open
    select p.id, p.full_name, p.department_id, g::date, 'absent', 'No attendance and no approved leave', null
      from people p cross join generate_series(p_from, least(p_to, (now() at time zone 'Asia/Kolkata')::date - 1), interval '1 day') g left join shifts sh on sh.id = p.shift_id
     where extract(isodow from g)::int = any(coalesce(sh.days, '{1,2,3,4,5,6}'))
       and not exists (select 1 from attendance_days a where a.user_id = p.id and a.day = g::date)
       and not exists (select 1 from leaves l where l.user_id = p.id and l.status = 'approved' and g::date between l.starts_on and l.ends_on)
       and not is_company_holiday(p.org_id, g::date)
       and p.created_at < g
  ) x order by day desc, full_name
$function$;

-- ───────────────────────────────────────────────────────────────────────────────────── 7. the board
-- 0088's attendance_board. A day with no row is Week off, Holiday, On leave or Absent — in that order.
-- (A Sunday used to read "Absent" for everyone.) Same columns, so create-or-replace is enough.
create or replace function attendance_board(p_day date default null)
returns table(user_id uuid, full_name text, avatar_url text, designation text, department_id uuid, presence presence_status, status_text text, att_status text,
              first_in timestamptz, last_out timestamptz, minutes_worked integer, late boolean, on_leave boolean, leave_kind text, shift_name text, in_meeting boolean,
              mode text, missing_checkout boolean, absence_reason text, absence_note text)
language sql stable security definer set search_path = public as $$
  with d as (select coalesce(p_day, (now() at time zone 'Asia/Kolkata')::date) as day)
  select p.id, p.full_name, p.avatar_url, p.designation, p.department_id, p.presence, p.status_text,
         coalesce(ad.status,
                  case when not (extract(isodow from d.day)::int = any(coalesce(s.days, '{1,2,3,4,5,6}'::int[]))) then 'weekend'
                       when is_company_holiday(p.org_id, d.day) then 'holiday'
                       when l.id is not null then 'leave'
                       else 'absent' end),
         ad.first_in, ad.last_out, coalesce(ad.minutes_worked,0), coalesce(ad.late,false), l.id is not null, l.kind, s.name,
         exists (select 1 from meetings m join meeting_participants mp on mp.meeting_id = m.id where mp.user_id = p.id and now() between m.starts_at and coalesce(m.ends_at, m.starts_at + interval '1 hour')),
         ad.mode, coalesce(ad.missing_checkout, false),
         case when ad.status = 'absent' then ad.absence_reason end, case when ad.status = 'absent' then ad.absence_note end
    from d cross join profiles p
    left join attendance_days ad on ad.user_id = p.id and ad.day = d.day
    left join leaves l on l.user_id = p.id and l.status = 'approved' and d.day between l.starts_on and l.ends_on
    left join shifts s on s.id = p.shift_id
   where p.org_id = current_org() and p.is_active and not p.is_external
     and (is_lead_plus() or has_admin_perm('attendance.manage') or p.department_id = current_department() or p.id = auth.uid())
   order by p.full_name
$$;

-- ───────────────────────────────────────────────────────────────────────────────────── 8. live view
-- 0088's workforce_live. On a holiday nobody is "not in"; the day's holiday is returned so the page can
-- say so. (Also: a week-off day no longer counts everyone as "not in".)
create or replace function workforce_live() returns jsonb
language sql stable security definer set search_path = public as $$
  with d as (select (now() at time zone 'Asia/Kolkata')::date as day,
                    company_holiday_name(current_org(), (now() at time zone 'Asia/Kolkata')::date) as hol),
  scope as (select p.* from profiles p where p.org_id = current_org() and p.is_active and not p.is_external and (can_see_workforce(null) and (is_manager_plus() or has_admin_perm('attendance.manage') or is_hr() or p.department_id = current_department())))
  select case when not can_see_workforce(null) then jsonb_build_object('error','forbidden') else jsonb_build_object(
    'day', (select day from d),
    'holiday', (select hol from d),
    'counts', (select jsonb_build_object(
        'headcount', count(*),
        'present', count(*) filter (where a.first_in is not null and a.last_out is null),
        'checked_out', count(*) filter (where a.last_out is not null),
        'remote', count(*) filter (where s.presence = 'remote'),
        'field', count(*) filter (where s.presence = 'field'),
        'on_break', count(*) filter (where s.presence in ('break','lunch')),
        'in_meeting', count(*) filter (where s.presence = 'in_meeting'),
        'focus', count(*) filter (where s.presence = 'focus'),
        'late', count(*) filter (where a.late),
        'on_leave', count(*) filter (where l.id is not null),
        -- 0088: a reported absence is its own count, no longer part of "not in"
        'absent', count(*) filter (where a.status = 'absent' and a.absence_reported_at is not null and l.id is null),
        'not_in', count(*) filter (where a.first_in is null and l.id is null and d.hol is null
                                     and extract(isodow from d.day)::int = any(coalesce(sh.days, '{1,2,3,4,5,6}'::int[]))
                                     and not (a.status = 'absent' and a.absence_reported_at is not null)))
      from scope s cross join d
      left join attendance_days a on a.user_id = s.id and a.day = d.day
      left join leaves l on l.user_id = s.id and l.status = 'approved' and d.day between l.starts_on and l.ends_on
      left join shifts sh on sh.id = s.shift_id),
    'departments', (select coalesce(jsonb_agg(to_jsonb(c)), '[]') from department_coverage() c),
    'open_breaks', (select coalesce(jsonb_agg(jsonb_build_object('user_id', e.user_id, 'name', person_name(e.user_id), 'department_id', s.department_id, 'type', e.break_type, 'since', e.occurred_at,
          'minutes', extract(epoch from (now() - e.occurred_at))::int / 60, 'max', bt.max_minutes, 'over', extract(epoch from (now() - e.occurred_at))/60 > coalesce(bt.max_minutes, 15)) order by e.occurred_at), '[]')
        from attendance_events e join scope s on s.id = e.user_id left join break_types bt on bt.org_id = e.org_id and bt.key = e.break_type
        where e.kind = 'break_start' and (e.occurred_at at time zone 'Asia/Kolkata')::date = (select day from d)
          and not exists (select 1 from attendance_events x where x.user_id = e.user_id and x.kind in ('break_end','clock_out') and x.occurred_at > e.occurred_at)),
    'not_in', (select coalesce(jsonb_agg(jsonb_build_object('user_id', s.id, 'name', s.full_name, 'department_id', s.department_id, 'shift_start', sh.start_time,
          'minutes_late', greatest(0, extract(epoch from ((now() at time zone 'Asia/Kolkata')::time - coalesce(sh.start_time, time '09:30')))::int / 60)) order by s.full_name), '[]')
        from scope s cross join d left join shifts sh on sh.id = s.shift_id
        where d.hol is null
          and not exists (select 1 from attendance_days a where a.user_id = s.id and a.day = d.day)
          and not exists (select 1 from leaves l where l.user_id = s.id and l.status = 'approved' and d.day between l.starts_on and l.ends_on)
          and (now() at time zone 'Asia/Kolkata')::time > coalesce(sh.start_time, time '09:30') and extract(isodow from d.day)::int = any(coalesce(sh.days, '{1,2,3,4,5,6}'::int[]))),
    -- 0088: who reported themselves absent today, and why
    'absent_list', (select coalesce(jsonb_agg(jsonb_build_object('user_id', s.id, 'name', s.full_name, 'department_id', s.department_id,
          'reason', a.absence_reason, 'note', a.absence_note, 'reported_at', a.absence_reported_at) order by s.full_name), '[]')
        from scope s cross join d join attendance_days a on a.user_id = s.id and a.day = d.day
        where a.status = 'absent' and a.absence_reported_at is not null),
    'missing_checkout', (select coalesce(jsonb_agg(jsonb_build_object('user_id', a.user_id, 'name', person_name(a.user_id), 'day', a.day, 'first_in', a.first_in)), '[]')
        from attendance_days a join scope s on s.id = a.user_id cross join d where a.missing_checkout and a.day < d.day and a.day >= d.day - 3),
    'inactive', operational_inactivity((attendance_settings()->>'idle_hours')::int),
    'exceptions_today', (select count(*) from attendance_exceptions((select day from d), (select day from d), null)),
    'coverage_alerts', (select coalesce(jsonb_agg(jsonb_build_object('department', c.name, 'shortfall', c.shortfall)), '[]') from department_coverage() c where c.shortfall > 0)
  ) end
$$;

-- ───────────────────────────────────────────────────────────────────────────────────── 9. coverage
-- 0019's department_coverage: no minimum is required on a company holiday, so there is no shortfall
-- and nobody is "not in".
create or replace function department_coverage(p_at timestamptz default now())
returns table(department_id uuid, name text, color text, required int, available int, on_break int, in_meeting int, on_leave int, remote int, field int, not_in int, shortfall int, on_duty text, status text)
language sql stable security definer set search_path = public as $$
  with d as (select (p_at at time zone 'Asia/Kolkata')::date as day, (p_at at time zone 'Asia/Kolkata')::time as t, extract(isodow from p_at at time zone 'Asia/Kolkata')::int as dow,
                    is_company_holiday(current_org(), (p_at at time zone 'Asia/Kolkata')::date) as hol)
  select dp.id, dp.name, dp.color,
    coalesce((select max(cr.min_people) from coverage_requirements cr, d where cr.department_id = dp.id and cr.team_id is null and d.dow = any(cr.days) and d.t between cr.from_time and cr.to_time and not d.hol), 0),
    (select count(*)::int from profiles p where p.department_id = dp.id and p.is_active and p.presence in ('available','busy','focus','on_call')),
    (select count(*)::int from profiles p where p.department_id = dp.id and p.is_active and p.presence in ('break','lunch')),
    (select count(*)::int from profiles p where p.department_id = dp.id and p.is_active and p.presence = 'in_meeting'),
    (select count(*)::int from profiles p, d where p.department_id = dp.id and p.is_active and exists (select 1 from leaves l where l.user_id = p.id and l.status = 'approved' and d.day between l.starts_on and l.ends_on)),
    (select count(*)::int from profiles p where p.department_id = dp.id and p.is_active and p.presence = 'remote'),
    (select count(*)::int from profiles p where p.department_id = dp.id and p.is_active and p.presence = 'field'),
    (select count(*)::int from profiles p, d where p.department_id = dp.id and p.is_active and not p.is_external and not d.hol and not exists (select 1 from attendance_days a where a.user_id = p.id and a.day = d.day) and not exists (select 1 from leaves l where l.user_id = p.id and l.status = 'approved' and d.day between l.starts_on and l.ends_on)),
    greatest(coalesce((select max(cr.min_people) from coverage_requirements cr, d where cr.department_id = dp.id and cr.team_id is null and d.dow = any(cr.days) and d.t between cr.from_time and cr.to_time and not d.hol), 0)
      - (select count(*)::int from profiles p where p.department_id = dp.id and p.is_active and p.presence in ('available','busy','focus','on_call','remote','field')), 0),
    person_name(dp.on_duty_user_id),
    dp.status
  from departments dp where dp.org_id = current_org() and can_see_workforce(null) order by dp.position
$$;

-- 0019's coverage_forecast. A holiday is its own risk ("holiday", nothing required); only Sunday is
-- "weekend" — Saturday is a working day.
create or replace function coverage_forecast(p_from date default current_date, p_to date default current_date + 13, p_department uuid default null)
returns table(day date, department_id uuid, name text, expected int, on_leave int, required int, risk text, absentees text[])
language sql stable security definer set search_path = public as $$
  select d::date, dp.id, dp.name,
    (select count(*)::int from profiles p where p.department_id = dp.id and p.is_active and not p.is_external and p.status in ('active','probation')),
    (select count(*)::int from profiles p where p.department_id = dp.id and p.is_active and exists (select 1 from leaves l where l.user_id = p.id and l.status in ('approved','pending') and d::date between l.starts_on and l.ends_on)),
    case when is_company_holiday(dp.org_id, d::date) then 0
         else coalesce((select max(cr.min_people) from coverage_requirements cr where cr.department_id = dp.id and cr.team_id is null and extract(isodow from d)::int = any(cr.days)), 0) end,
    case when extract(isodow from d) = 7 then 'weekend'
         when is_company_holiday(dp.org_id, d::date) then 'holiday'
         when (select count(*) from profiles p where p.department_id = dp.id and p.is_active and not p.is_external and p.status in ('active','probation'))
              - (select count(*) from profiles p where p.department_id = dp.id and p.is_active and exists (select 1 from leaves l where l.user_id = p.id and l.status = 'approved' and d::date between l.starts_on and l.ends_on))
              < coalesce((select max(cr.min_people) from coverage_requirements cr where cr.department_id = dp.id and cr.team_id is null and extract(isodow from d)::int = any(cr.days)), 0) then 'uncovered'
         when (select count(*) from profiles p where p.department_id = dp.id and p.is_active and exists (select 1 from leaves l where l.user_id = p.id and l.status in ('approved','pending') and d::date between l.starts_on and l.ends_on))
              > coalesce((select max(cr.max_leave_same_day) from coverage_requirements cr where cr.department_id = dp.id), 1) then 'thin'
         else 'ok' end,
    (select coalesce(array_agg(p.full_name), '{}') from profiles p where p.department_id = dp.id and p.is_active and exists (select 1 from leaves l where l.user_id = p.id and l.status in ('approved','pending') and d::date between l.starts_on and l.ends_on))
  from generate_series(p_from, p_to, interval '1 day') d cross join departments dp
  where dp.org_id = current_org() and (p_department is null or dp.id = p_department) and can_see_workforce(dp.id)
  order by d, dp.position
$$;

-- ───────────────────────────────────────────────────────────────────────────────────── 10. nudges
-- 0093's ten-minute job. On a company holiday nobody is nudged to check in, no manager is told, and
-- no coverage alert fires. Check-out reminders are untouched: someone who chose to work still has to
-- close their day.
create or replace function public.attendance_cron_tick()
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare r record; b record; c record; s jsonb; n_notin int := 0; n_break int := 0; n_cov int := 0; n_out int := 0; n_closed int := 0;
  t_local time := (now() at time zone 'Asia/Kolkata')::time; d_local date := (now() at time zone 'Asia/Kolkata')::date;
  v_close timestamptz; base timestamptz; v_final boolean; v_title text; v_body text; v_hol boolean;
begin
  for r in select o.id as org_id from organizations o loop
    s := jsonb_build_object('not_in_alert_minutes', 45, 'break_alert_manager_multiplier', 2) || attendance_org_settings(r.org_id);
    v_hol := is_company_holiday(r.org_id, d_local);
    insert into notifications (user_id, kind, title, body, link, entity_type, entity_id)
    select p.id, 'information', 'Forgot to check in?', 'You have not checked in today. If you are working, check in from the clock in the top bar; if you are on leave, apply so your team knows.', '/attendance', 'attendance_missing', p.id
      from profiles p left join shifts sh on sh.id = p.shift_id
     where not v_hol and p.org_id = r.org_id and p.is_active and not p.is_external and p.status in ('active','probation') and (s->>'employee_alerts')::boolean
       and extract(isodow from d_local)::int = any(coalesce(sh.days, '{1,2,3,4,5,6}'))
       and t_local > coalesce(sh.start_time, time '09:30') + make_interval(mins => (s->>'not_in_alert_minutes')::int)
       and t_local < coalesce(sh.start_time, time '09:30') + interval '4 hours'
       and not exists (select 1 from attendance_days a where a.user_id = p.id and a.day = d_local)
       and not exists (select 1 from leaves l where l.user_id = p.id and l.status = 'approved' and d_local between l.starts_on and l.ends_on)
       and not exists (select 1 from notifications n where n.user_id = p.id and n.entity_type = 'attendance_missing' and n.created_at::date = current_date);
    get diagnostics n_notin = row_count;
    insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
    select p.manager_id, 'information', person_name(p.id) || ' has not checked in', 'No check-in and no approved leave today.', '/workforce', 'attendance_missing_mgr', p.id, p.id
      from profiles p where not v_hol and p.org_id = r.org_id and p.manager_id is not null
       and exists (select 1 from notifications n where n.user_id = p.id and n.entity_type = 'attendance_missing' and n.created_at > now() - interval '90 minutes' and n.created_at < now() - interval '60 minutes')
       and not exists (select 1 from attendance_days a where a.user_id = p.id and a.day = d_local)
       and not exists (select 1 from notifications n where n.user_id = p.manager_id and n.entity_type = 'attendance_missing_mgr' and n.entity_id = p.id and n.created_at::date = current_date);
    for b in select e.id, e.user_id, e.org_id, e.occurred_at, coalesce(bt.max_minutes, 15) as mx, p.manager_id, extract(epoch from (now() - e.occurred_at))::int / 60 as mins
               from attendance_events e join profiles p on p.id = e.user_id left join break_types bt on bt.org_id = e.org_id and bt.key = e.break_type
              where e.org_id = r.org_id and e.kind = 'break_start' and e.occurred_at > now() - interval '12 hours'
                and not exists (select 1 from attendance_events x where x.user_id = e.user_id and x.kind in ('break_end','clock_out') and x.occurred_at > e.occurred_at) loop
      if b.mins >= b.mx and not exists (select 1 from notifications n where n.user_id = b.user_id and n.entity_type = 'break_over' and n.entity_id = b.id) then
        insert into notifications (user_id, kind, title, body, link, entity_type, entity_id) values (b.user_id, 'information', 'Break time is up', 'Your break has passed ' || b.mx || ' minutes. Tap "End break" when you are back.', '/attendance', 'break_over', b.id);
        n_break := n_break + 1;
      end if;
      if b.manager_id is not null and b.mins >= b.mx * (s->>'break_alert_manager_multiplier')::int and not exists (select 1 from notifications n where n.user_id = b.manager_id and n.entity_type = 'break_over_mgr' and n.entity_id = b.id) then
        insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id) values (b.manager_id, 'information', person_name(b.user_id) || ' is still on a break', b.mins || ' minutes so far (limit ' || b.mx || '). They may have forgotten to end it.', '/workforce', 'break_over_mgr', b.id, b.user_id);
      end if;
    end loop;
    insert into notifications (user_id, kind, priority, title, body, link, entity_type, entity_id)
    select coalesce(d.on_duty_user_id, d.head_id), 'information'::notification_kind, 'important', d.name || ' is under-covered', 'Fewer people available than the coverage requirement right now.', '/workforce', 'coverage_gap', d.id
      from departments d
     where not v_hol and d.org_id = r.org_id and coalesce(d.on_duty_user_id, d.head_id) is not null and t_local between time '08:00' and time '21:00' and extract(isodow from d_local) between 1 and 6
       and exists (select 1 from coverage_requirements cr where cr.department_id = d.id and cr.team_id is null and extract(isodow from d_local)::int = any(cr.days) and t_local between cr.from_time and cr.to_time
                     and cr.min_people <= (select count(*) from profiles p where p.department_id = d.id and p.is_active)
                     and cr.min_people > (select count(*) from profiles p where p.department_id = d.id and p.is_active and p.presence in ('available','busy','focus','on_call','remote','field')))
       and not exists (select 1 from notifications n where n.user_id = coalesce(d.on_duty_user_id, d.head_id) and n.entity_type = 'coverage_gap' and n.entity_id = d.id
                         and (n.read_at is null or (n.created_at at time zone 'Asia/Kolkata')::date = d_local));
    get diagnostics n_cov = row_count;

    -- Check-out reminders (0093). Nothing before the shift ends; then first, follow-ups, final notice.
    if (s->>'employee_alerts')::boolean then
      for c in select a.user_id, a.day, a.working_until, a.reminders_sent, a.last_reminder_at, a.final_notice_at, w.shift_end,
                      (select max(e.occurred_at) from attendance_events e where e.user_id = a.user_id and e.kind = 'clock_in'
                         and e.occurred_at >= (a.day::timestamp at time zone 'Asia/Kolkata') and e.occurred_at < ((a.day + 2)::timestamp at time zone 'Asia/Kolkata')
                         and attendance_work_day(e.user_id, e.occurred_at, e.kind) = a.day) as last_in
                 from attendance_days a cross join lateral attendance_day_window(a.user_id, a.day) w
                where a.org_id = r.org_id and a.first_in is not null and a.last_out is null and a.day >= d_local - 1
                  and now() >= w.shift_end loop
        v_close := attendance_close_at(c.user_id, c.day);
        continue when v_close is null or now() >= v_close;
        base := greatest(c.shift_end, coalesce(c.working_until, c.shift_end), coalesce(c.last_in, c.shift_end));
        v_final := false;
        if c.final_notice_at is null and now() >= v_close - make_interval(mins => (s->>'checkout_final_notice_minutes')::int) then
          v_final := true;
        elsif now() >= v_close - make_interval(mins => (s->>'checkout_final_notice_minutes')::int) then
          continue;
        elsif c.reminders_sent = 0 and now() >= base + make_interval(mins => (s->>'checkout_reminder_minutes')::int) then
          null;
        elsif c.reminders_sent between 1 and (s->>'checkout_max_followups')::int
              and now() >= coalesce(c.last_reminder_at, base) + make_interval(mins => (s->>'checkout_followup_minutes')::int) then
          null;
        else
          continue;
        end if;
        if v_final then
          v_title := 'Your day will be closed at ' || to_char(v_close at time zone 'Asia/Kolkata', 'HH24:MI');
          v_body := 'You are still clocked in. If you have finished, clock out now; if you are still working, say so and we will wait.';
        else
          v_title := 'Still working?';
          v_body := 'Your shift ended at ' || to_char(c.shift_end at time zone 'Asia/Kolkata', 'HH24:MI') || ' and you are still clocked in. Clock out when you finish, or tell us you are still working.';
        end if;
        -- each reminder replaces the one before
        update notifications set read_at = now() where user_id = c.user_id and entity_type = 'checkout_reminder' and read_at is null;
        insert into notifications (user_id, kind, priority, title, body, link, entity_type, entity_id, meta)
        values (c.user_id, 'action_required', 'important', v_title, v_body, '/attendance', 'checkout_reminder', c.user_id,
                jsonb_build_object('day', c.day, 'actions', 'checkout', 'final', v_final, 'close_at', v_close));
        if v_final then
          update attendance_days set final_notice_at = now() where user_id = c.user_id and day = c.day;
        else
          update attendance_days set reminders_sent = reminders_sent + 1, last_reminder_at = now() where user_id = c.user_id and day = c.day;
        end if;
        n_out := n_out + 1;
      end loop;
    end if;
  end loop;
  n_closed := attendance_auto_checkout();
  return jsonb_build_object('not_in', n_notin, 'breaks', n_break, 'coverage', n_cov, 'checkout', n_out, 'closed', n_closed);
end $function$;

-- ───────────────────────────────────────────────────────────────────────────────────── 11. summaries
-- 0019's attendance_daily_summary with 0057/0058's casts (those were applied to the live function in
-- place, so the file text of 0019 is stale) — plus: no summary for a holiday, and the company line is
-- counted from the recipient's OWN company only.
create or replace function attendance_daily_summary() returns int
language plpgsql security definer set search_path = public as $$
declare r record; n int := 0; y date := (now() at time zone 'Asia/Kolkata')::date - 1; body text; cnt record;
begin
  if extract(isodow from y) = 7 then return 0; end if;
  for r in select d.id, d.name, d.org_id, coalesce(d.head_id, d.on_duty_user_id) as to_user from departments d where coalesce(d.head_id, d.on_duty_user_id) is not null loop
    continue when is_company_holiday(r.org_id, y);
    select count(*) filter (where a.status not in ('leave','absent')) present, count(*) filter (where a.late) late, count(*) filter (where a.missing_checkout) mc,
           (select count(*) from profiles p where p.department_id = r.id and p.is_active and not p.is_external and p.status in ('active','probation')) head,
           (select count(*) from profiles p where p.department_id = r.id and p.is_active and exists (select 1 from leaves l where l.user_id = p.id and l.status = 'approved' and y between l.starts_on and l.ends_on)) lv
      into cnt from attendance_days a join profiles p on p.id = a.user_id where p.department_id = r.id and a.day = y;
    if cnt.head = 0 then continue; end if;
    body := format('%s of %s present · %s late · %s on leave · %s without check-out · %s absent', cnt.present, cnt.head, cnt.late, cnt.lv, cnt.mc, greatest(cnt.head - cnt.present - cnt.lv, 0));
    insert into notifications (user_id, kind, title, body, link, entity_type, entity_id) values (r.to_user, 'information', r.name || ' — attendance ' || to_char(y, 'DD Mon'), body, '/workforce?tab=exceptions', 'attendance_summary', r.id);
    n := n + 1;
  end loop;
  -- HR / attendance admins get the company line
  insert into notifications (user_id, kind, title, body, link, entity_type, entity_id)
  select distinct aa.user_id, 'information'::notification_kind, 'Company attendance ' || to_char(y, 'DD Mon'),
         (select format('%s present · %s late · %s remote · %s missing check-out', count(*) filter (where ad.status not in ('leave','absent')), count(*) filter (where ad.late), count(*) filter (where ad.mode = 'remote'), count(*) filter (where ad.missing_checkout))
            from attendance_days ad where ad.day = y and ad.org_id = pr.org_id),
         '/workforce', 'attendance_summary_hr', null::uuid
    from admin_assignments aa join admin_roles ar on ar.id = aa.admin_role_id join profiles pr on pr.id = aa.user_id
   where ('attendance.manage' = any(ar.permissions) or 'hr.manage' = any(ar.permissions) or '*' = any(ar.permissions)) and (aa.expires_at is null or aa.expires_at > now())
     and not is_company_holiday(pr.org_id, y);
  return n;
end $$;

-- ───────────────────────────────────────────────────────────────────────────────────── 12. reminders
-- Seven days and one day ahead, once per person per holiday, at 08:30 IST.
create or replace function holiday_reminders() returns int
language plpgsql security definer set search_path = public as $$
declare v_today date := (now() at time zone 'Asia/Kolkata')::date; r record; c int; n int := 0;
begin
  for r in select h.id, h.org_id, h.day, h.name, (h.day - v_today) as ahead
             from company_holidays h where (h.day - v_today) in (1, 7) loop
    insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, meta)
    select p.id, 'information',
           case when r.ahead = 1 then 'Tomorrow is a company holiday: ' || r.name else 'Company holiday in a week: ' || r.name end,
           to_char(r.day, 'FMDay, FMDD FMMonth YYYY') || '. Attendance is not expected and nobody is marked absent.',
           '/leave?tab=holidays', 'holiday_reminder', r.id, jsonb_build_object('ahead', r.ahead)
      from profiles p
     where p.org_id = r.org_id and p.is_active and not p.is_external
       and not exists (select 1 from notifications x where x.user_id = p.id and x.entity_type = 'holiday_reminder' and x.entity_id = r.id and x.meta->>'ahead' = r.ahead::text);
    get diagnostics c = row_count;
    n := n + c;
  end loop;
  return n;
end $$;

select cron.schedule('ghl_holiday_reminders', '0 3 * * *', $$select holiday_reminders()$$);   -- 08:30 IST

-- ───────────────────────────────────────────────────────────────────────────────────── 13. for HR
-- What changing a holiday date touches, before it is saved. Counts only.
create or replace function holiday_change_impact(p_day date) returns jsonb
language sql stable security definer set search_path = public as $$
  select case when not can_manage_holidays() then jsonb_build_object('error', 'forbidden') else jsonb_build_object(
    'day', p_day,
    'in_past', p_day < (now() at time zone 'Asia/Kolkata')::date,
    'already_holiday', is_company_holiday(current_org(), p_day),
    'people', (select count(*) from profiles p where p.org_id = current_org() and p.is_active and not p.is_external),
    'worked', (select count(*) from attendance_days a where a.org_id = current_org() and a.day = p_day and a.status not in ('leave','absent')),
    'reported_absent', (select count(*) from attendance_days a where a.org_id = current_org() and a.day = p_day and a.status = 'absent'),
    'leaves', (select count(*) from leaves l where l.org_id = current_org() and l.status in ('approved','pending') and p_day between l.starts_on and l.ends_on)
  ) end
$$;

-- ───────────────────────────────────────────────────────────────────────────────────── 14. for payroll
-- One person, one range, every day classified once, in the precedence used everywhere:
--   worked > week off > holiday > leave (paid / unpaid) > absent.
-- `unpaid_days` is absent + unpaid leave and NEVER includes a company holiday or a week off. Half days
-- are reported separately (`half_day`) — what a half day costs is a payroll policy, not ours.
-- Volatile on purpose: viewing someone else's summary is logged as a payroll record access.
create or replace function attendance_pay_summary(p_user uuid, p_from date, p_to date) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  tgt profiles%rowtype; v_today date := (now() at time zone 'Asia/Kolkata')::date; res jsonb;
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

-- ───────────────────────────────────────────────────────────────────────────────────── 15. self-test
-- A table that stores an intention is not a control until something asks it a question (0053). These
-- fail if a later rewrite of an attendance function drops the holiday question.
create or replace function test_company_holidays() returns jsonb
language plpgsql stable security definer set search_path = public, cron as $$
declare checks jsonb := '[]'::jsonb; n int; fn text; bad text[] := '{}';
begin
  if not selftest_allowed() then raise exception 'forbidden'; end if;

  select count(*) into n from pg_class c join pg_attribute a on a.attrelid = c.oid
   where c.oid = 'public.company_holidays'::regclass and a.attname = 'org_id' and a.attnotnull and c.relrowsecurity;
  checks := checks || jsonb_build_object('name', 'holidays:tenant_scoped', 'ok', n = 1,
    'detail', case when n = 1 then 'company_holidays carries org_id and has row level security on.' else 'company_holidays is missing org_id or row level security.' end);

  select count(*) into n from pg_policies where schemaname = 'public' and tablename = 'company_holidays'
     and (coalesce(qual, '') || coalesce(with_check, '')) like '%current_org()%';
  checks := checks || jsonb_build_object('name', 'holidays:policies_org_scoped', 'ok', n >= 4,
    'detail', case when n >= 4 then 'Every command on company_holidays is scoped to the caller''s company.' else 'Some command on company_holidays has no org-scoped policy.' end);

  select count(*) into n from pg_policies where schemaname = 'public' and tablename = 'company_holidays' and cmd in ('INSERT', 'UPDATE', 'DELETE')
     and (coalesce(qual, '') || coalesce(with_check, '')) like '%holidays.manage%';
  checks := checks || jsonb_build_object('name', 'holidays:writes_gated', 'ok', n = 3,
    'detail', case when n = 3 then 'Adding, changing and removing a holiday each require holidays.manage (or HR).' else 'A write on company_holidays is not gated by holidays.manage.' end);

  select count(*) into n from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname in ('is_company_holiday', 'company_holiday_name', 'holiday_reminders', 'leave_days_for', 'calendar_holiday_guard', 'calendar_holiday_sync')
     and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'));
  checks := checks || jsonb_build_object('name', 'holidays:helpers_internal', 'ok', n = 0,
    'detail', case when n = 0 then 'The holiday helpers answer for any company id, so only the functions that need them can call them.' else n || ' holiday helper(s) are executable by signed-in or anonymous callers.' end);

  foreach fn in array array['attendance_exceptions', 'attendance_board', 'attendance_cron_tick', 'attendance_daily_summary', 'workforce_live', 'department_coverage', 'coverage_forecast'] loop
    select count(*) into n from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = fn and p.prosrc like '%company_holiday%';
    if n = 0 then bad := bad || fn; end if;
  end loop;
  checks := checks || jsonb_build_object('name', 'holidays:attendance_asks', 'ok', cardinality(bad) = 0,
    'detail', case when cardinality(bad) = 0 then 'Every place that infers an absence or raises an alert asks whether the company was closed.'
                   else 'These no longer ask whether the day is a company holiday, so a holiday would read as absence again: ' || array_to_string(bad, ', ') end);

  select count(*) into n from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'leave_before_change' and p.prosrc like '%leave_days_for%';
  checks := checks || jsonb_build_object('name', 'holidays:leave_days_server_side', 'ok', n = 1,
    'detail', case when n = 1 then 'The database, not the browser, decides how many days a leave is.' else 'leave_before_change no longer computes leave days: a holiday would burn leave balance again.' end);

  select count(*) into n from pg_trigger t where t.tgrelid = 'public.company_holidays'::regclass and not t.tgisinternal
     and t.tgname in ('company_holidays_before', 'company_holidays_after_ins', 'company_holidays_after_upd', 'company_holidays_after_del');
  checks := checks || jsonb_build_object('name', 'holidays:triggers_attached', 'ok', n = 4,
    'detail', case when n = 4 then 'Holiday changes are audited, mirrored to the calendar and announced.' else 'A company_holidays trigger is missing: changes would go unaudited or unmirrored.' end);

  select count(*) into n from pg_trigger t where t.tgrelid = 'public.calendar_events'::regclass and not t.tgisinternal
     and t.tgname in ('calendar_holiday_guard', 'calendar_holiday_sync');
  checks := checks || jsonb_build_object('name', 'holidays:calendar_in_sync', 'ok', n = 2,
    'detail', case when n = 2 then 'A holiday added on the Calendar becomes a company holiday, so the Calendar and attendance cannot disagree.' else 'The Calendar holiday triggers are missing: a holiday could show on the Calendar and still be counted as absence.' end);

  select count(*) into n from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'company_holidays';
  checks := checks || jsonb_build_object('name', 'holidays:realtime_published', 'ok', n = 1,
    'detail', case when n = 1 then 'Open sessions hear about holiday changes without a reload.' else 'company_holidays is not published to Realtime: other people see a change only after a reload.' end);

  select count(*) into n from cron.job where jobname = 'ghl_holiday_reminders' and active;
  checks := checks || jsonb_build_object('name', 'holidays:reminders_scheduled', 'ok', n = 1,
    'detail', case when n = 1 then 'Holiday reminders go out daily at 08:30 IST.' else 'The holiday reminder cron is not scheduled.' end);

  return selftest_result(checks);
end $$;

-- 0078's registry with the new suite appended.
create or replace function public.platform_self_test()
returns jsonb language plpgsql set search_path to 'public' as $function$
declare
  suites  jsonb := '{}'::jsonb;
  checks  jsonb := '[]'::jsonb;
  one     jsonb;
  err_msg text;
  names   text[] := array['rls_role_sweep','tenant_scoping','policy_recursion','returning_policies',
                          'function_volatility','enum_casts','access_control','delegation','entitlements','runtime_health','messaging','registration','holidays'];
  nm      text;
begin
  if not selftest_allowed() then
    raise exception 'forbidden: platform_self_test() requires platform admin, company admin, or the service role';
  end if;

  foreach nm in array names loop
    begin
      case nm
        when 'rls_role_sweep'      then one := test_rls_role_sweep();
        when 'tenant_scoping'      then one := test_tenant_scoping();
        when 'policy_recursion'    then one := test_policy_recursion();
        when 'returning_policies'  then one := test_returning_policies();
        when 'function_volatility' then one := test_function_volatility();
        when 'enum_casts'          then one := test_enum_casts();
        when 'access_control'      then one := test_access_control();
        when 'delegation'          then one := test_delegation();
        when 'entitlements'        then one := test_entitlements();
        when 'runtime_health'      then one := test_runtime_health();
        when 'messaging'           then one := test_messaging();
        when 'registration'        then one := test_registration();
        when 'holidays'            then one := test_company_holidays();
        else raise exception 'unknown check %', nm;
      end case;
    exception when others then
      get stacked diagnostics err_msg = message_text;
      one := selftest_result(jsonb_build_array(jsonb_build_object(
        'name', nm || ':crashed', 'ok', false,
        'detail', 'the check itself raised: ' || err_msg)));
    end;

    suites := suites || jsonb_build_object(nm, one);
    checks := checks || (
      select coalesce(jsonb_agg(jsonb_build_object(
               'suite', nm, 'name', e->>'name', 'ok', (e->>'ok')::boolean, 'detail', e->>'detail')), '[]'::jsonb)
        from jsonb_array_elements(coalesce(one->'checks', '[]'::jsonb)) e);
  end loop;

  return jsonb_build_object(
    'ok',     (select count(*) from jsonb_array_elements(checks) e where not (e->>'ok')::boolean) = 0,
    'passed', (select count(*) from jsonb_array_elements(checks) e where (e->>'ok')::boolean),
    'failed', (select count(*) from jsonb_array_elements(checks) e where not (e->>'ok')::boolean),
    'checks', checks,
    'suites', suites,
    'ran_at', now()
  );
end $function$;

-- ───────────────────────────────────────────────────────────────────────────────────── 16. grants
-- A new function is granted to anon AND authenticated by default (0068): revoke both explicitly, then
-- give back only what the browser needs.
revoke execute on function
  is_company_holiday(uuid, date), company_holiday_name(uuid, date), leave_days_for(uuid, date, date, boolean),
  holiday_reminders(), company_holidays_before(), company_holidays_after(), calendar_holiday_guard(), calendar_holiday_sync()
  from public, anon, authenticated;

revoke execute on function can_manage_holidays(), holiday_change_impact(date), attendance_pay_summary(uuid, date, date), test_company_holidays() from public, anon;
grant execute on function can_manage_holidays(), holiday_change_impact(date), attendance_pay_summary(uuid, date, date), test_company_holidays() to authenticated;

revoke execute on function leave_days(date, date, boolean) from public, anon;
grant execute on function leave_days(date, date, boolean) to authenticated;
