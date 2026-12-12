-- 0084_attendance_checkout_reliability.sql
--
-- Attendance: a forgotten check-out is reported once, a late-night check-out is accepted, a
-- re-opened day stays open, and HR can put a real check-out time on an automatically closed day.
--
-- Investigated 2026-12-12 from a report that "Clock out" was clicked but not recorded. The server
-- log showed every `clock` request in December answered 200 and saved; on the days in question no
-- clock-out request ever arrived. So nothing here changes how a saved event is stored. What this
-- migration fixes is everything around it:
--
--   1. attendance_exceptions(): an automatically closed day was reported up to THREE times —
--      Missing check-out, plus Early leave and Short day computed from the time the nightly job
--      guessed (the last moment the app saw the person). It now reports Missing check-out only,
--      "Closed automatically at HH:MM". Late minutes are measured from the same start time the
--      Late flag is decided by (the company's working hours), minutes are rounded rather than
--      truncated, and late / early leave / short day are not raised on a day outside the person's
--      working days (a Saturday clock-in is not a "short day").
--
--   2. A session belongs to the day it started. `attendance_work_day()` assigns a clock-out or break
--      event after midnight to the previous day when that day's session is still open, so:
--        - clock() accepts a clock-out at 00:30 for a session opened the evening before (it used to
--          refuse with "Not clocked in", and the nightly job then closed the day at a guessed time);
--        - attendance_recompute() counts those minutes on the day the work started.
--      For every event recorded so far the work day equals the calendar day (nobody has clocked out
--      after midnight), so no existing day changes.
--
--   3. attendance_recompute(): "Clock in again" after a clock-out left last_out pointing at the
--      first clock-out, so a re-opened day looked closed — no reminder, no automatic close.
--      A clock-in now re-opens the day.
--
--   4. attendance_auto_checkout(): closes at no earlier than the LAST clock-in (not the first),
--      honours the existing `auto_checkout_after_minutes` setting, and understands shifts that
--      end after midnight (it closed a 22:00–07:00 shift at 22:01).
--
--   5. clock(): one clock action per person at a time (transaction advisory lock), so two clicks in
--      two widgets cannot both pass the state check; a second clock-out says "Already clocked out at
--      HH:MM" instead of the misleading "Not clocked in"; the result carries the work day.
--
--   6. correct_checkout_time(): managers / attendance.manage can replace an AUTOMATIC check-out with
--      the time the person actually left. Only an automatic check-out can be corrected, never one
--      the person recorded; the change is audited and the person is told. Until now a correction
--      could change a day's status but never its times, so a request "I left at 18:05" could not be
--      honoured.
--
-- No existing attendance row is modified by this migration.

-- ---------------------------------------------------------------------------------------------
-- 2. Work day
-- ---------------------------------------------------------------------------------------------
create or replace function attendance_work_day(p_user uuid, p_at timestamptz, p_kind text) returns date
language sql stable security definer set search_path = public as $$
  select case
    when p_kind = 'clock_in' then (p_at at time zone 'Asia/Kolkata')::date
    else coalesce((
      select (ci.occurred_at at time zone 'Asia/Kolkata')::date
        from attendance_events ci
       where ci.user_id = p_user and ci.kind = 'clock_in'
         and ci.occurred_at < p_at and ci.occurred_at > p_at - interval '16 hours'
         and (ci.occurred_at at time zone 'Asia/Kolkata')::date < (p_at at time zone 'Asia/Kolkata')::date
         -- the session it opened is still open at p_at
         and not exists (select 1 from attendance_events x where x.user_id = p_user and x.kind in ('clock_in','clock_out') and x.occurred_at > ci.occurred_at and x.occurred_at < p_at)
       order by ci.occurred_at desc limit 1
    ), (p_at at time zone 'Asia/Kolkata')::date)
  end
$$;
revoke execute on function attendance_work_day(uuid, timestamptz, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 2 + 3. Recompute a day from the events that belong to it
-- ---------------------------------------------------------------------------------------------
create or replace function attendance_recompute(p_user uuid, p_day date) returns void
language plpgsql security definer set search_path = public as $$
declare
  e record; open_in timestamptz; open_break timestamptz; worked int := 0; brk int := 0; fin timestamptz; lout timestamptz; md text; o uuid;
  wstart time; grace int; late_flag boolean := false; st text;
begin
  select org_id into o from profiles where id = p_user;
  select coalesce((settings->'working_hours'->>'start')::time, time '09:30'), coalesce((settings->'attendance'->>'grace_minutes')::int, 15)
    into wstart, grace from organizations where id = o;
  for e in select * from attendance_events
            where user_id = p_user
              and occurred_at >= (p_day::timestamp at time zone 'Asia/Kolkata')
              and occurred_at <  ((p_day + 2)::timestamp at time zone 'Asia/Kolkata')
              and attendance_work_day(user_id, occurred_at, kind) = p_day
            order by occurred_at loop
    if e.kind = 'clock_in' then
      if fin is null then fin := e.occurred_at; md := e.mode; end if;
      open_in := e.occurred_at;
      lout := null;                       -- a clock-in re-opens the day
    elsif e.kind = 'clock_out' then
      if open_in is not null then worked := worked + extract(epoch from (e.occurred_at - open_in))/60; open_in := null; end if;
      if open_break is not null then open_break := null; end if;
      lout := e.occurred_at;
    elsif e.kind = 'break_start' then open_break := e.occurred_at;
    elsif e.kind = 'break_end' then
      if open_break is not null then brk := brk + extract(epoch from (e.occurred_at - open_break))/60; open_break := null; end if;
    end if;
  end loop;
  if fin is null then
    delete from attendance_days where user_id = p_user and day = p_day and status not in ('leave','absent');
    return;
  end if;
  late_flag := (fin at time zone 'Asia/Kolkata')::time > (wstart + (grace * interval '1 minute'));
  st := case when md = 'half_day' then 'half_day' when md in ('remote','field','travel','training') then md when late_flag then 'late' else 'present' end;
  insert into attendance_days (org_id, user_id, day, first_in, last_out, minutes_worked, minutes_break, mode, status, late, missing_checkout)
  values (o, p_user, p_day, fin, lout, greatest(worked - brk, 0), brk, md, st, late_flag, lout is null)
  on conflict (user_id, day) do update set first_in = excluded.first_in, last_out = excluded.last_out, minutes_worked = excluded.minutes_worked,
    minutes_break = excluded.minutes_break, mode = excluded.mode, status = excluded.status, late = excluded.late, missing_checkout = excluded.missing_checkout;
end $$;

-- The insert trigger recomputes the day the event belongs to (only this line changes).
create or replace function attendance_after_event() returns trigger
language plpgsql security definer set search_path = public as $$
declare pres presence_status; txt text;
begin
  perform attendance_recompute(new.user_id, attendance_work_day(new.user_id, new.occurred_at, new.kind));
  pres := case new.kind
    when 'clock_in' then (case when new.mode = 'remote' then 'remote' when new.mode in ('field','client_visit','travel') then 'field' else 'available' end)::presence_status
    when 'clock_out' then 'offline'::presence_status
    when 'break_start' then 'break'::presence_status
    when 'break_end' then 'available'::presence_status end;
  txt := case new.kind when 'clock_in' then case when new.mode = 'office' then null else initcap(replace(new.mode,'_',' ')) end when 'clock_out' then 'Checked out' when 'break_start' then 'On a break' else null end;
  update profiles set presence = pres, status_text = txt, last_seen_at = now() where id = new.user_id;
  insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary, new_value)
  values (new.org_id, new.user_id, 'attendance.' || new.kind, 'attendance', new.id, initcap(replace(new.kind,'_',' ')) || case when new.kind = 'clock_in' then ' (' || new.mode || ')' else '' end, jsonb_build_object('mode', new.mode, 'source', new.source));
  return null;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 5. clock()
-- ---------------------------------------------------------------------------------------------
create or replace function clock(p_kind text, p_mode text default 'office', p_note text default null, p_location jsonb default null, p_source text default 'web', p_break_type text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare last_kind text; last_at timestamptz; prev_kind text; prev_at timestamptz; o uuid; eid uuid; cov jsonb; warn boolean := false; used int; cnt int; pol break_policies; bt break_types; msg text; v_day date;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  select org_id into o from profiles where id = auth.uid() and is_active;
  if o is null then raise exception 'inactive'; end if;
  -- One clock action per person at a time: two clicks (two widgets, two tabs) cannot both pass the check below.
  perform pg_advisory_xact_lock(hashtextextended('ghl.clock:' || auth.uid()::text, 0));
  select kind, occurred_at into last_kind, last_at from attendance_events
   where user_id = auth.uid() and (occurred_at at time zone 'Asia/Kolkata')::date = (now() at time zone 'Asia/Kolkata')::date
   order by occurred_at desc limit 1;
  -- Nothing yet today: a session opened before midnight may still be running (late night, night shift).
  if last_kind is null and p_kind <> 'clock_in' then
    select kind, occurred_at into prev_kind, prev_at from attendance_events
     where user_id = auth.uid() and occurred_at > now() - interval '16 hours' order by occurred_at desc limit 1;
    if prev_kind in ('clock_in','break_start','break_end') then last_kind := prev_kind; last_at := prev_at; end if;
  end if;
  if p_kind = 'clock_in' and last_kind in ('clock_in','break_start','break_end') then raise exception 'Already clocked in'; end if;
  if p_kind = 'clock_out' and last_kind = 'clock_out' then raise exception 'Already clocked out at %', to_char(last_at at time zone 'Asia/Kolkata', 'HH24:MI'); end if;
  if p_kind = 'clock_out' and last_kind is null then raise exception 'Not clocked in'; end if;
  if p_kind = 'break_start' and (last_kind is null or last_kind not in ('clock_in','break_end')) then raise exception 'Not clocked in'; end if;
  if p_kind = 'break_end' and (last_kind is null or last_kind <> 'break_start') then raise exception 'Not on a break'; end if;
  v_day := attendance_work_day(auth.uid(), now(), p_kind);
  if p_kind = 'break_start' then
    pol := break_policy_for(auth.uid());
    select * into bt from break_types where org_id = o and key = coalesce(p_break_type, 'tea') and active;
    if bt.requires_note and coalesce(p_note, '') = '' then raise exception 'This break type needs a short note'; end if;
    select coalesce(minutes_break, 0) into used from attendance_days where user_id = auth.uid() and day = v_day;
    select count(*) into cnt from attendance_events
     where user_id = auth.uid() and kind = 'break_start'
       and occurred_at >= (v_day::timestamp at time zone 'Asia/Kolkata') and occurred_at < ((v_day + 2)::timestamp at time zone 'Asia/Kolkata')
       and attendance_work_day(user_id, occurred_at, kind) = v_day;
    if pol.id is not null and cnt >= pol.max_count then raise exception 'Break limit reached for today (% breaks). Talk to your lead if you need more.', pol.max_count; end if;
    if pol.id is not null and used >= pol.max_total_minutes then raise exception 'You have used your break time for today (% min).', pol.max_total_minutes; end if;
    cov := coverage_after_break(auth.uid());
    if (cov->>'available_now')::int < (cov->>'min_available')::int then
      if (cov->>'block')::boolean then raise exception 'Nobody else is available in your department right now. Please coordinate before taking a break.'; end if;
      warn := true;
    end if;
  end if;
  insert into attendance_events (org_id, user_id, kind, mode, note, location, source, break_type, coverage_warning)
  values (o, auth.uid(), p_kind, coalesce(p_mode,'office'), p_note, p_location, coalesce(p_source,'web'), case when p_kind = 'break_start' then coalesce(p_break_type,'tea') end, warn) returning id into eid;
  if warn then
    msg := person_name(auth.uid()) || ' started a break; nobody else is marked available in the department.';
    insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
    select coalesce(d.on_duty_user_id, d.head_id), 'information', 'Coverage gap', msg, '/workforce', 'attendance', eid, auth.uid()
      from departments d join profiles p on p.department_id = d.id where p.id = auth.uid() and coalesce(d.on_duty_user_id, d.head_id) is not null and coalesce(d.on_duty_user_id, d.head_id) <> auth.uid();
  end if;
  return jsonb_build_object('id', eid, 'kind', p_kind, 'at', now(), 'day', v_day, 'coverage_warning', warn, 'break_max_minutes', bt.max_minutes);
end $$;

-- ---------------------------------------------------------------------------------------------
-- 4. Nightly automatic check-out
-- ---------------------------------------------------------------------------------------------
create or replace function attendance_auto_checkout() returns int
language plpgsql security definer set search_path = public as $$
declare r record; n int := 0; when_out timestamptz; shift_end timestamptz; v_last_in timestamptz;
begin
  for r in select a.user_id, a.org_id, a.day, a.first_in, p.last_seen_at,
                  coalesce(sh.start_time, time '09:30') as start_time, coalesce(sh.end_time, time '18:30') as end_time,
                  coalesce((o.settings->'attendance'->>'auto_checkout_after_minutes')::int, 240) as after_min,
                  (select max(e.occurred_at) from attendance_events e
                    where e.user_id = a.user_id and e.kind = 'clock_in'
                      and e.occurred_at >= (a.day::timestamp at time zone 'Asia/Kolkata') and e.occurred_at < ((a.day + 1)::timestamp at time zone 'Asia/Kolkata')) as last_in
             from attendance_days a join profiles p on p.id = a.user_id join organizations o on o.id = a.org_id left join shifts sh on sh.id = p.shift_id
            where a.first_in is not null and a.last_out is null and a.day < (now() at time zone 'Asia/Kolkata')::date
              and coalesce((o.settings->'attendance'->>'auto_checkout')::boolean, true) loop
    -- A shift that ends at or before it starts ends the next morning.
    shift_end := ((r.day + case when r.end_time <= r.start_time then 1 else 0 end)::timestamp + r.end_time) at time zone 'Asia/Kolkata';
    continue when now() < shift_end + make_interval(mins => greatest(r.after_min, 0));
    v_last_in := coalesce(r.last_in, r.first_in);
    when_out := greatest(v_last_in + interval '1 minute', least(coalesce(r.last_seen_at, v_last_in), shift_end));
    insert into attendance_events (org_id, user_id, kind, mode, occurred_at, source, note) values (r.org_id, r.user_id, 'clock_out', 'office', when_out, 'auto', 'Auto check-out: no check-out was recorded');
    update attendance_days set missing_checkout = true where user_id = r.user_id and day = r.day;
    insert into notifications (user_id, kind, title, body, link, entity_type, entity_id)
    values (r.user_id, 'information', 'We closed your day for ' || to_char(r.day, 'DD Mon'), 'No check-out was recorded, so the day was closed automatically at ' || to_char(when_out at time zone 'Asia/Kolkata', 'HH24:MI') || '. Open Attendance to tell us when you actually left.', '/attendance', 'auto_checkout', r.user_id);
    n := n + 1;
  end loop;
  return n;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 1. Exceptions
-- ---------------------------------------------------------------------------------------------
create or replace function attendance_exceptions(p_from date, p_to date, p_department uuid default null)
returns table(user_id uuid, full_name text, department_id uuid, day date, kind text, detail text, minutes int)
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
    select p.id, p.full_name, p.department_id, g::date, 'absent', 'No attendance and no approved leave', null
      from people p cross join generate_series(p_from, least(p_to, (now() at time zone 'Asia/Kolkata')::date - 1), interval '1 day') g left join shifts sh on sh.id = p.shift_id
     where extract(isodow from g)::int = any(coalesce(sh.days, '{1,2,3,4,5}'))
       and not exists (select 1 from attendance_days a where a.user_id = p.id and a.day = g::date)
       and not exists (select 1 from leaves l where l.user_id = p.id and l.status = 'approved' and g::date between l.starts_on and l.ends_on)
       and p.created_at < g
  ) x order by day desc, full_name
$$;

-- ---------------------------------------------------------------------------------------------
-- 6. Correct an automatic check-out to the real time
-- ---------------------------------------------------------------------------------------------
create or replace function correct_checkout_time(p_user uuid, p_day date, p_time time, p_note text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare o uuid; ev attendance_events; v_ts timestamptz; v_prev timestamptz; v_old timestamptz;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  if not coalesce(is_manager_plus() or has_admin_perm('attendance.manage'), false) then raise exception 'forbidden'; end if;
  select org_id into o from profiles where id = p_user;
  if o is null or o is distinct from current_org() then raise exception 'That person is not in this company.'; end if;
  if p_user = auth.uid() and not coalesce(has_admin_perm('attendance.manage'), false) then raise exception 'Ask your manager or HR to correct your own attendance.'; end if;
  if length(trim(coalesce(p_note, ''))) < 8 then raise exception 'Give a reason of at least 8 characters — the employee sees it.'; end if;

  select e.* into ev from attendance_events e join attendance_days a on a.user_id = e.user_id and a.day = p_day and a.last_out = e.occurred_at
   where e.user_id = p_user and e.kind = 'clock_out' and e.source = 'auto' limit 1;
  if ev.id is null then raise exception 'That day was not closed automatically, so there is no automatic check-out to correct.'; end if;

  v_old := ev.occurred_at;
  v_ts := (p_day::timestamp + p_time) at time zone 'Asia/Kolkata';
  select max(occurred_at) into v_prev from attendance_events where user_id = p_user and occurred_at < v_old and occurred_at > v_old - interval '20 hours';
  if v_prev is not null and v_ts <= v_prev then raise exception 'The check-out must be after %, the last thing recorded that day.', to_char(v_prev at time zone 'Asia/Kolkata', 'HH24:MI'); end if;
  if v_ts > now() then raise exception 'The check-out cannot be in the future.'; end if;

  update attendance_events set occurred_at = v_ts, source = 'correction',
         note = 'Check-out corrected from ' || to_char(v_old at time zone 'Asia/Kolkata', 'HH24:MI') || ' by ' || coalesce(person_name(auth.uid()), 'a manager') || ': ' || trim(p_note)
   where id = ev.id;
  perform attendance_recompute(p_user, p_day);
  update attendance_days set corrected_by = auth.uid(), correction_note = trim(p_note), missing_checkout = false where user_id = p_user and day = p_day;

  insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary, old_value, new_value)
  values (o, auth.uid(), 'attendance.checkout_corrected', 'profile', p_user,
          p_day::text || ' check-out ' || to_char(v_old at time zone 'Asia/Kolkata', 'HH24:MI') || ' → ' || to_char(v_ts at time zone 'Asia/Kolkata', 'HH24:MI'),
          jsonb_build_object('occurred_at', v_old, 'source', 'auto'), jsonb_build_object('occurred_at', v_ts, 'source', 'correction', 'note', trim(p_note)));
  if p_user <> auth.uid() then
    insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
    values (p_user, 'information', 'Your check-out on ' || to_char(p_day, 'DD Mon') || ' was corrected',
            'It now reads ' || to_char(v_ts at time zone 'Asia/Kolkata', 'HH24:MI') || ' (was closed automatically at ' || to_char(v_old at time zone 'Asia/Kolkata', 'HH24:MI') || '). ' || trim(p_note),
            '/attendance', 'attendance', p_user, auth.uid());
  end if;
  return jsonb_build_object('day', p_day, 'from', v_old, 'to', v_ts);
end $$;
revoke execute on function correct_checkout_time(uuid, date, time, text) from public, anon;
grant execute on function correct_checkout_time(uuid, date, time, text) to authenticated;
