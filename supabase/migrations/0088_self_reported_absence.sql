-- 0088 — An employee can mark themselves absent for today.
--
-- `attendance_days.status = 'absent'` has existed since 0009, but only a manager could set it (through
-- correct_attendance); otherwise "absent" was inferred from a working day with no clock-in and no
-- approved leave. Somebody who knew at 8 a.m. that they could not come in had no way to say so: their
-- manager saw "Not yet in", the not-in nudges fired at them and at their manager, and the day later
-- appeared as an unexplained absence.
--
-- What this adds, and what it deliberately does not touch:
--   * report_absence(reason, note) — TODAY only (future days are Leave, which has balances, cover and
--     handover), the caller's own row only, no approval (it is a report of fact; the manager is told
--     at once). It refuses once they have clocked in, when approved leave already covers today, when a
--     manager has already recorded the day, and on a day that is not one of their working days.
--   * cancel_absence() — the person can take it back the same day, while they have not clocked in.
--   * Clocking in after reporting absent needs no special handling: attendance_recompute already
--     upserts the day's real status over it, and a trigger below then clears the absence fields.
--   * No leave balance is touched. A manager or HR can record the day as leave with the existing
--     correction; a leave that deducts a balance still goes through the Leave module.
--   * attendance_recompute, clock() and every calculation of hours are unchanged.
--
-- Places that would have hidden a reported absence, fixed here:
--   * attendance_exceptions() reported "absent" only for a day with NO attendance row; a reported
--     absence is a row, so it would have dropped out of the Exceptions tab. It is now listed (today
--     included), with its reason. The existing unreported-absence branch is unchanged.
--   * workforce_live() counted any day without a clock-in as "not in". A reported absence is now
--     counted and listed separately (`absent`, `absent_list`).
--   * attendance_board() now returns the reason, so the board can show "Absent" instead of
--     "Not yet in" for somebody who said they are not coming.
-- The not-in nudges (attendance_cron_tick) already skip anybody with an attendance row for the day,
-- so a person who reported absent is not nagged, and neither is their manager.

-- ------------------------------------------------------------------ columns
alter table attendance_days
  add column if not exists absence_reason text check (absence_reason in ('sick','family','transport','other')),
  add column if not exists absence_note text check (char_length(absence_note) <= 300),
  add column if not exists absence_reported_at timestamptz;

comment on column attendance_days.absence_reason is 'Self-reported absence (report_absence): sick | family | transport | other. Cleared when the status stops being absent.';
comment on column attendance_days.absence_reported_at is 'When the person reported this day absent themselves. Null for an inferred absence or a manager correction.';

create or replace function absence_reason_label(p text) returns text
language sql immutable set search_path = public as $$
  select case p when 'sick' then 'Sick' when 'family' then 'Family emergency' when 'transport' then 'Travel or transport' when 'other' then 'Other' end
$$;

-- The absence fields describe a reported absence; once the day is anything else (they clocked in after
-- all, or a manager recorded it as leave) they no longer describe it.
create or replace function attendance_days_absence_clear() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.status is distinct from 'absent' then
    new.absence_reason := null; new.absence_note := null; new.absence_reported_at := null;
  end if;
  return new;
end $$;

drop trigger if exists attendance_days_absence_clear on attendance_days;
create trigger attendance_days_absence_clear before update of status on attendance_days
  for each row when (old.absence_reported_at is not null) execute function attendance_days_absence_clear();

-- ------------------------------------------------------------ report / cancel
create or replace function report_absence(p_reason text, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  p profiles%rowtype;
  v_day date := (now() at time zone 'Asia/Kolkata')::date;
  ad attendance_days%rowtype;
  wdays int[];
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  told uuid[] := '{}';
  head uuid;
  who uuid;
begin
  if me is null then raise exception 'Sign in first'; end if;
  if coalesce(p_reason, '') not in ('sick','family','transport','other') then raise exception 'Choose a reason'; end if;
  if p_reason = 'other' and v_note is null then raise exception 'Add a short note when the reason is Other'; end if;
  if char_length(coalesce(v_note, '')) > 300 then raise exception 'Keep the note under 300 characters'; end if;

  -- One attendance action per person at a time: the same lock clock() takes, so a clock-in and an
  -- absence report from two tabs cannot both pass their checks.
  perform pg_advisory_xact_lock(hashtextextended('ghl.clock:' || me::text, 0));

  select * into p from profiles where id = me;
  if not found or not coalesce(p.is_active, false) then raise exception 'Your account is not active'; end if;

  select coalesce(sh.days, '{1,2,3,4,5}') into wdays from profiles pr left join shifts sh on sh.id = pr.shift_id where pr.id = me;
  if not (extract(isodow from v_day)::int = any(coalesce(wdays, '{1,2,3,4,5}'))) then
    raise exception 'Today is not one of your working days, so there is nothing to mark';
  end if;

  if exists (select 1 from leaves l where l.user_id = me and l.status = 'approved' and v_day between l.starts_on and l.ends_on) then
    raise exception 'You are already on approved leave today';
  end if;

  select * into ad from attendance_days where user_id = me and day = v_day;
  if found then
    if ad.first_in is not null then raise exception 'You have already clocked in today'; end if;
    if ad.absence_reported_at is null then
      raise exception 'Today is already recorded as %. Ask your manager if that is wrong', coalesce(nullif(ad.status, ''), 'something else');
    end if;
  end if;

  insert into attendance_days (org_id, user_id, day, status, absence_reason, absence_note, absence_reported_at)
  values (p.org_id, me, v_day, 'absent', p_reason, v_note, now())
  on conflict (user_id, day) do update set absence_reason = excluded.absence_reason, absence_note = excluded.absence_note;

  -- Only the first report notifies; changing the reason later does not ping anybody again.
  if ad.user_id is null then
    select d.head_id into head from departments d where d.id = p.department_id;
    foreach who in array array_remove(array[p.manager_id, head], null) loop
      if who <> me and not (who = any(told)) and exists (select 1 from profiles x where x.id = who and x.is_active) then
        insert into notifications (user_id, org_id, kind, priority, title, body, link, entity_type, entity_id, actor_id)
        values (who, p.org_id, 'information', 'important',
                p.full_name || ' is absent today',
                absence_reason_label(p_reason) || coalesce(' — ' || v_note, ''),
                '/attendance?tab=team', 'attendance_absence', me, me);
        told := told || who;
      end if;
    end loop;
    insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary, new_value)
    values (p.org_id, me, 'attendance.absence_reported', 'profile', me, v_day::text || ' → absent (' || p_reason || ')',
            jsonb_build_object('reason', p_reason, 'note', v_note, 'notified', to_jsonb(told)));
  end if;

  return jsonb_build_object('ok', true, 'day', v_day, 'reason', p_reason, 'notified', coalesce(array_length(told, 1), 0), 'updated', ad.user_id is not null);
end $$;

create or replace function cancel_absence() returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  p profiles%rowtype;
  v_day date := (now() at time zone 'Asia/Kolkata')::date;
  ad attendance_days%rowtype;
  head uuid;
  who uuid;
begin
  if me is null then raise exception 'Sign in first'; end if;
  perform pg_advisory_xact_lock(hashtextextended('ghl.clock:' || me::text, 0));
  select * into ad from attendance_days where user_id = me and day = v_day;
  if not found or ad.absence_reported_at is null or ad.status <> 'absent' then
    raise exception 'You have not marked yourself absent today';
  end if;
  if ad.first_in is not null then raise exception 'You have already clocked in today'; end if;

  delete from attendance_days where user_id = me and day = v_day;

  select * into p from profiles where id = me;
  select d.head_id into head from departments d where d.id = p.department_id;
  foreach who in array array_remove(array[p.manager_id, case when head is distinct from p.manager_id then head end], null) loop
    if who <> me then
      insert into notifications (user_id, org_id, kind, priority, title, body, link, entity_type, entity_id, actor_id)
      values (who, p.org_id, 'information', 'normal', p.full_name || ' is no longer marked absent today',
              'They took back their absence report.', '/attendance?tab=team', 'attendance_absence', me, me);
    end if;
  end loop;
  insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary)
  values (p.org_id, me, 'attendance.absence_cancelled', 'profile', me, v_day::text || ' absence withdrawn');
  return jsonb_build_object('ok', true, 'day', v_day);
end $$;

revoke execute on function report_absence(text, text), cancel_absence(), attendance_days_absence_clear() from public, anon;
grant execute on function report_absence(text, text), cancel_absence() to authenticated;

-- --------------------------------------------------- attendance_board (+ reason)
drop function if exists attendance_board(date);
create function attendance_board(p_day date default null)
returns table(user_id uuid, full_name text, avatar_url text, designation text, department_id uuid, presence presence_status, status_text text, att_status text,
              first_in timestamptz, last_out timestamptz, minutes_worked integer, late boolean, on_leave boolean, leave_kind text, shift_name text, in_meeting boolean,
              mode text, missing_checkout boolean, absence_reason text, absence_note text)
language sql stable security definer set search_path = public as $$
  with d as (select coalesce(p_day, (now() at time zone 'Asia/Kolkata')::date) as day)
  select p.id, p.full_name, p.avatar_url, p.designation, p.department_id, p.presence, p.status_text,
         coalesce(ad.status, case when l.id is not null then 'leave' else 'absent' end),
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
revoke execute on function attendance_board(date) from public, anon;
grant execute on function attendance_board(date) to authenticated;

-- ------------------------------------------- attendance_exceptions (+ reported)
create or replace function attendance_exceptions(p_from date, p_to date, p_department uuid default null)
returns table(user_id uuid, full_name text, department_id uuid, day date, kind text, detail text, minutes integer)
language sql stable security definer set search_path = public as $$
  with s as (select (attendance_settings()) as j),
  people as (select p.* from profiles p where p.org_id = current_org() and p.is_active and not p.is_external and (p_department is null or p.department_id = p_department)
              and (can_see_workforce(p.department_id) and (is_manager_plus() or has_admin_perm('attendance.manage') or is_hr() or p.department_id = current_department() or p.id = auth.uid()) or p.id = auth.uid())),
  d as (
    select a.*, p.full_name, p.department_id as dept_id,
           coalesce(sh.days, '{1,2,3,4,5}') as wdays, coalesce(sh.end_time, time '18:30') as end_t,
           coalesce((select (o.settings->'working_hours'->>'start')::time from organizations o where o.id = a.org_id), time '09:30') as start_t,
           -- closed by the nightly job: its time is a guess, not a departure
           (a.last_out is not null and exists (select 1 from attendance_events e where e.user_id = a.user_id and e.kind = 'clock_out' and e.source = 'auto' and e.occurred_at = a.last_out)) as auto_closed
      from attendance_days a join people p on p.id = a.user_id left join shifts sh on sh.id = p.shift_id
     where a.day between p_from and p_to
  )
  select * from (
    select d.user_id, d.full_name, d.dept_id, d.day, 'late', 'Arrived ' || to_char(d.first_in at time zone 'Asia/Kolkata', 'HH24:MI'),
           greatest(0, round(extract(epoch from ((d.first_in at time zone 'Asia/Kolkata')::time - d.start_t)) / 60))::int
      from d where d.late and extract(isodow from d.day)::int = any(d.wdays)
    union all
    select d.user_id, d.full_name, d.dept_id, d.day, 'early_leave', 'Left ' || to_char(d.last_out at time zone 'Asia/Kolkata', 'HH24:MI'),
           round(extract(epoch from (d.end_t - (d.last_out at time zone 'Asia/Kolkata')::time)) / 60)::int
      from d, s
     where d.last_out is not null and not d.auto_closed and coalesce(d.mode, '') <> 'half_day' and extract(isodow from d.day)::int = any(d.wdays)
       and (d.last_out at time zone 'Asia/Kolkata')::time < d.end_t - make_interval(mins => (s.j->>'early_leave_minutes')::int)
    union all
    select d.user_id, d.full_name, d.dept_id, d.day, 'missing_checkout',
           case when d.auto_closed then 'Closed automatically at ' || to_char(d.last_out at time zone 'Asia/Kolkata', 'HH24:MI') else 'No check-out recorded' end, null
      from d where d.missing_checkout and d.day < (now() at time zone 'Asia/Kolkata')::date
    union all
    select d.user_id, d.full_name, d.dept_id, d.day, 'short_day', (d.minutes_worked / 60) || 'h ' || (d.minutes_worked % 60) || 'm worked', d.minutes_worked
      from d, s
     where d.last_out is not null and not d.auto_closed and coalesce(d.mode, '') <> 'half_day' and d.status not in ('leave','absent') and extract(isodow from d.day)::int = any(d.wdays)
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
    select p.id, p.full_name, p.department_id, g::date, 'absent', 'No attendance and no approved leave', null
      from people p cross join generate_series(p_from, least(p_to, (now() at time zone 'Asia/Kolkata')::date - 1), interval '1 day') g left join shifts sh on sh.id = p.shift_id
     where extract(isodow from g)::int = any(coalesce(sh.days, '{1,2,3,4,5}'))
       and not exists (select 1 from attendance_days a where a.user_id = p.id and a.day = g::date)
       and not exists (select 1 from leaves l where l.user_id = p.id and l.status = 'approved' and g::date between l.starts_on and l.ends_on)
       and p.created_at < g
  ) x order by day desc, full_name
$$;

-- ------------------------------------------------- workforce_live (+ absent)
create or replace function workforce_live() returns jsonb
language sql stable security definer set search_path = public as $$
  with d as (select (now() at time zone 'Asia/Kolkata')::date as day),
  scope as (select p.* from profiles p where p.org_id = current_org() and p.is_active and not p.is_external and (can_see_workforce(null) and (is_manager_plus() or has_admin_perm('attendance.manage') or is_hr() or p.department_id = current_department())))
  select case when not can_see_workforce(null) then jsonb_build_object('error','forbidden') else jsonb_build_object(
    'day', (select day from d),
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
        'not_in', count(*) filter (where a.first_in is null and l.id is null and not (a.status = 'absent' and a.absence_reported_at is not null)))
      from scope s cross join d left join attendance_days a on a.user_id = s.id and a.day = d.day left join leaves l on l.user_id = s.id and l.status = 'approved' and d.day between l.starts_on and l.ends_on),
    'departments', (select coalesce(jsonb_agg(to_jsonb(c)), '[]') from department_coverage() c),
    'open_breaks', (select coalesce(jsonb_agg(jsonb_build_object('user_id', e.user_id, 'name', person_name(e.user_id), 'department_id', s.department_id, 'type', e.break_type, 'since', e.occurred_at,
          'minutes', extract(epoch from (now() - e.occurred_at))::int / 60, 'max', bt.max_minutes, 'over', extract(epoch from (now() - e.occurred_at))/60 > coalesce(bt.max_minutes, 15)) order by e.occurred_at), '[]')
        from attendance_events e join scope s on s.id = e.user_id left join break_types bt on bt.org_id = e.org_id and bt.key = e.break_type
        where e.kind = 'break_start' and (e.occurred_at at time zone 'Asia/Kolkata')::date = (select day from d)
          and not exists (select 1 from attendance_events x where x.user_id = e.user_id and x.kind in ('break_end','clock_out') and x.occurred_at > e.occurred_at)),
    'not_in', (select coalesce(jsonb_agg(jsonb_build_object('user_id', s.id, 'name', s.full_name, 'department_id', s.department_id, 'shift_start', sh.start_time,
          'minutes_late', greatest(0, extract(epoch from ((now() at time zone 'Asia/Kolkata')::time - coalesce(sh.start_time, time '09:30')))::int / 60)) order by s.full_name), '[]')
        from scope s cross join d left join shifts sh on sh.id = s.shift_id
        where not exists (select 1 from attendance_days a where a.user_id = s.id and a.day = d.day)
          and not exists (select 1 from leaves l where l.user_id = s.id and l.status = 'approved' and d.day between l.starts_on and l.ends_on)
          and (now() at time zone 'Asia/Kolkata')::time > coalesce(sh.start_time, time '09:30') and extract(isodow from d.day)::int = any(coalesce(sh.days, '{1,2,3,4,5}'))),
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
