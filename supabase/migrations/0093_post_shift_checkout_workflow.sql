-- 0093 — After the shift: reminders, "still working", a safe automatic close, and overtime.
--
-- Approved 2026-12-15 (defaults as proposed; overtime recorded automatically; check-out reminders
-- reach phones during quiet hours).
--
-- What changes
--  * Nothing is said before the shift ends. 15 minutes after it, if the person is still clocked in,
--    one reminder; then a follow-up every 60 minutes, at most 3, each replacing the one before.
--    30 minutes before the automatic close, a final notice saying when the day will be closed.
--    Clocking out withdraws all of them (0092's trigger, unchanged).
--  * "Still working" is a real action now (confirm_still_working): it records that the person was
--    working at that moment and when they expect to finish (1 h, 2 h, or until they clock out).
--    Reminders pause until then; the automatic close moves with it. It used to be a one-hour snooze
--    kept in one browser's localStorage, which the phone and the database knew nothing about.
--  * The automatic close runs in the 10-minute job instead of once at 02:00: after
--    max(shift end, "working until", the last clock-in) + the grace (auto_checkout_after_minutes,
--    240), and never later than the next shift's start. The time it records is evidence-based and
--    the evidence is kept on the day (checkout_evidence):
--       still_working  — they confirmed they were working; closed at the later of that confirmation
--                        and their last activity up to the time they said they would work until
--       last_activity  — closed at their last activity in the app (before the shift ended)
--       shift_end      — still active at shift end with no confirmation; closed at shift end
--    It is still marked missing_checkout, so it is listed for review and correction as before.
--  * Overtime: worked minutes (net of breaks) beyond the scheduled shift length, counted when it is
--    at least overtime_min_minutes (15). On an automatically closed day it is counted only when the
--    person confirmed they were still working; a guessed time never creates overtime. Recorded
--    automatically, no approval step. Only for days from overtime_from (the date this migration was
--    applied) — nothing before it is recomputed or re-judged.
--
-- What does NOT change
--  * No existing attendance row is rewritten. New columns arrive with their defaults (overtime 0,
--    no evidence, no reminders); recomputing any day before overtime_from gives exactly the stored
--    values, which is the 0086 accuracy check.
--  * Late / present / half-day / absent rules, clock(), corrections and leave are untouched.

-------------------------------------------------------------------------------- columns
alter table public.attendance_days
  add column if not exists still_working_at  timestamptz,
  add column if not exists working_until     timestamptz,
  add column if not exists reminders_sent    int not null default 0,
  add column if not exists last_reminder_at  timestamptz,
  add column if not exists final_notice_at   timestamptz,
  add column if not exists overtime_minutes  int not null default 0,
  add column if not exists checkout_evidence text;

do $$ begin
  alter table public.attendance_days add constraint attendance_days_checkout_evidence_chk
    check (checkout_evidence is null or checkout_evidence in ('still_working','last_activity','shift_end'));
exception when duplicate_object then null; end $$;

comment on column public.attendance_days.still_working_at is 'Last time the person confirmed "still working" after their shift (0093).';
comment on column public.attendance_days.working_until is 'When the person said they would finish; reminders pause until then (0093).';
comment on column public.attendance_days.overtime_minutes is 'Worked minutes beyond the scheduled shift length, when >= overtime_min_minutes (0093).';
comment on column public.attendance_days.checkout_evidence is 'For an automatic close: what the recorded time is based on (0093).';

-------------------------------------------------------------------------------- settings
-- First reminder 15 min after shift end (was 30), follow-ups, final notice, minimum overtime, and
-- the date overtime starts being recorded. Merged under any value a company already set except the
-- first-reminder delay, which was approved at 15.
update public.organizations o
   set settings = jsonb_set(coalesce(o.settings, '{}'::jsonb), '{attendance}',
         jsonb_build_object('checkout_followup_minutes', 60, 'checkout_max_followups', 3,
                            'checkout_final_notice_minutes', 30, 'overtime_min_minutes', 15)
         || coalesce(o.settings->'attendance', '{}'::jsonb)
         || jsonb_build_object('checkout_reminder_minutes', 15,
                               'overtime_from', to_char((now() at time zone 'Asia/Kolkata')::date, 'YYYY-MM-DD')),
         true);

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
    'overtime_min_minutes', 15)
  || coalesce((select settings->'attendance' from organizations where id = current_org()), '{}'::jsonb)
$function$;

-- A company created after this migration records overtime from the day it is created.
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
    'overtime_from', to_char(coalesce((o.created_at at time zone 'Asia/Kolkata')::date, date '2026-12-15'), 'YYYY-MM-DD'))
  || coalesce(o.settings->'attendance', '{}'::jsonb)
  from organizations o where o.id = p_org
$function$;

-------------------------------------------------------------------------------- the day's window
-- One place that knows when a person's working day starts, ends and when the next one starts.
-- A shift that ends at or before it starts ends the next morning (0084).
create or replace function public.attendance_day_window(p_user uuid, p_day date)
 returns table(shift_start timestamptz, shift_end timestamptz, next_start timestamptz, planned_minutes int, working_day boolean)
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  with s as (
    select coalesce(sh.start_time, time '09:30') as st, coalesce(sh.end_time, time '18:30') as en,
           coalesce(sh.days, '{1,2,3,4,5}') as days
      from profiles p left join shifts sh on sh.id = p.shift_id where p.id = p_user
  )
  select (p_day::timestamp + s.st) at time zone 'Asia/Kolkata',
         ((p_day + case when s.en <= s.st then 1 else 0 end)::timestamp + s.en) at time zone 'Asia/Kolkata',
         ((p_day + 1)::timestamp + s.st) at time zone 'Asia/Kolkata',
         (extract(epoch from (s.en - s.st))::int / 60 + case when s.en <= s.st then 1440 else 0 end),
         extract(isodow from p_day)::int = any(s.days)
    from s
$function$;

-------------------------------------------------------------------------------- recompute (+ overtime)
create or replace function public.attendance_recompute(p_user uuid, p_day date)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  e record; open_in timestamptz; open_break timestamptz; worked int := 0; brk int := 0; fin timestamptz; lout timestamptz; md text; o uuid; lout_auto boolean := false;
  wstart time; grace int; late_flag boolean := false; st text;
  cfg jsonb; ot int := 0; ot_from date; planned int; is_working_day boolean; prev_evidence text; prev_ot int;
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
      lout := null; lout_auto := false;   -- a clock-in re-opens the day
    elsif e.kind = 'clock_out' then
      if open_in is not null then worked := worked + extract(epoch from (e.occurred_at - open_in))/60; open_in := null; end if;
      if open_break is not null then open_break := null; end if;
      lout := e.occurred_at; lout_auto := (e.source = 'auto');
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

  -- Overtime (0093). Days before overtime_from keep whatever is stored (0), so recomputing history
  -- changes nothing.
  select checkout_evidence, overtime_minutes into prev_evidence, prev_ot from attendance_days where user_id = p_user and day = p_day;
  cfg := attendance_org_settings(o);
  ot_from := coalesce(nullif(cfg->>'overtime_from', '')::date, date '2026-12-15');
  if p_day >= ot_from then
    select w.planned_minutes, w.working_day into planned, is_working_day from attendance_day_window(p_user, p_day) w;
    if not coalesce(is_working_day, true) then planned := 0;
    elsif md = 'half_day' then planned := coalesce(planned, 0) / 2;
    end if;
    ot := greatest(greatest(worked - brk, 0) - coalesce(planned, 0), 0);
    if ot < coalesce((cfg->>'overtime_min_minutes')::int, 15) then ot := 0; end if;
    -- A guessed check-out never creates overtime; only a confirmed "still working" does.
    if lout_auto and coalesce(prev_evidence, '') <> 'still_working' then ot := 0; end if;
  else
    ot := coalesce(prev_ot, 0);
  end if;

  insert into attendance_days (org_id, user_id, day, first_in, last_out, minutes_worked, minutes_break, mode, status, late, missing_checkout, overtime_minutes)
  values (o, p_user, p_day, fin, lout, greatest(worked - brk, 0), brk, md, st, late_flag, lout is null or lout_auto, ot)
  on conflict (user_id, day) do update set first_in = excluded.first_in, last_out = excluded.last_out, minutes_worked = excluded.minutes_worked,
    minutes_break = excluded.minutes_break, mode = excluded.mode, status = excluded.status, late = excluded.late, missing_checkout = excluded.missing_checkout,
    overtime_minutes = excluded.overtime_minutes,
    -- evidence describes an automatic close; it means nothing once the person closed the day themselves
    checkout_evidence = case when lout_auto then attendance_days.checkout_evidence else null end,
    -- a day the person closed themselves starts any later reminder cycle from scratch
    reminders_sent   = case when lout is not null and not lout_auto then 0 else attendance_days.reminders_sent end,
    last_reminder_at = case when lout is not null and not lout_auto then null else attendance_days.last_reminder_at end,
    final_notice_at  = case when lout is not null and not lout_auto then null else attendance_days.final_notice_at end;
end $function$;

-------------------------------------------------------------------------------- when the day closes
-- The moment an open day would be closed automatically, from its window, the grace, "working
-- until" and the last clock-in. Never later than one minute before the next shift starts.
create or replace function public.attendance_close_at(p_user uuid, p_day date)
 returns timestamptz
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select least(
           greatest(w.shift_end, coalesce(a.working_until, w.shift_end),
                    coalesce((select max(e.occurred_at) from attendance_events e
                               where e.user_id = p_user and e.kind = 'clock_in'
                                 and e.occurred_at >= (p_day::timestamp at time zone 'Asia/Kolkata')
                                 and e.occurred_at < ((p_day + 2)::timestamp at time zone 'Asia/Kolkata')
                                 and attendance_work_day(e.user_id, e.occurred_at, e.kind) = p_day), w.shift_end))
           + make_interval(mins => greatest(coalesce((attendance_org_settings(a.org_id)->>'auto_checkout_after_minutes')::int, 240), 0)),
           w.next_start - interval '1 minute')
    from attendance_days a cross join lateral attendance_day_window(p_user, p_day) w
   where a.user_id = p_user and a.day = p_day
$function$;

-------------------------------------------------------------------------------- still working
create or replace function public.confirm_still_working(p_minutes int default 60)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  u uuid := auth.uid(); d record; w record; until_at timestamptz; grace int; v_close timestamptz;
  today date := (now() at time zone 'Asia/Kolkata')::date;
begin
  if u is null then raise exception 'Not signed in'; end if;
  if p_minutes is not null and (p_minutes < 15 or p_minutes > 720) then
    raise exception 'Choose between 15 minutes and 12 hours.';
  end if;
  select a.* into d from attendance_days a
   where a.user_id = u and a.first_in is not null and a.last_out is null and a.day >= today - 1
   order by a.day desc limit 1;
  if d.user_id is null then raise exception 'You are not clocked in.'; end if;
  select * into w from attendance_day_window(u, d.day);
  grace := greatest(coalesce((attendance_org_settings(d.org_id)->>'auto_checkout_after_minutes')::int, 240), 0);
  if p_minutes is null then
    -- "Until I clock out": no more follow-ups; the day is closed just before the next shift if
    -- they never do, with a final notice first.
    until_at := w.next_start - make_interval(mins => grace);
  else
    until_at := least(now() + make_interval(mins => p_minutes), w.next_start - make_interval(mins => grace));
  end if;
  until_at := greatest(until_at, now());
  update attendance_days
     set still_working_at = now(), working_until = until_at,
         reminders_sent = case when p_minutes is null then 999 else 0 end,
         last_reminder_at = null, final_notice_at = null
   where user_id = u and day = d.day;
  update notifications set read_at = now()
   where user_id = u and entity_type = 'checkout_reminder' and read_at is null;
  update profiles set last_seen_at = now() where id = u;
  v_close := attendance_close_at(u, d.day);
  return jsonb_build_object('day', d.day, 'working_until', until_at, 'close_at', v_close);
end $function$;

-------------------------------------------------------------------------------- automatic close
create or replace function public.attendance_auto_checkout()
 returns integer
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  r record; w record; n int := 0; when_out timestamptz; v_last_in timestamptz; v_close timestamptz;
  activity timestamptz; cap timestamptz; ev text; why text;
begin
  for r in select a.user_id, a.org_id, a.day, a.first_in, a.still_working_at, a.working_until, p.last_seen_at
             from attendance_days a join profiles p on p.id = a.user_id
            where a.first_in is not null and a.last_out is null
              and a.day <= (now() at time zone 'Asia/Kolkata')::date
              and coalesce((attendance_org_settings(a.org_id)->>'auto_checkout')::boolean, true) loop
    v_close := attendance_close_at(r.user_id, r.day);
    continue when v_close is null or now() < v_close;
    select * into w from attendance_day_window(r.user_id, r.day);
    v_last_in := coalesce((select max(e.occurred_at) from attendance_events e
                            where e.user_id = r.user_id and e.kind = 'clock_in'
                              and e.occurred_at >= (r.day::timestamp at time zone 'Asia/Kolkata')
                              and e.occurred_at < ((r.day + 2)::timestamp at time zone 'Asia/Kolkata')
                              and attendance_work_day(e.user_id, e.occurred_at, e.kind) = r.day), r.first_in);
    -- Activity counts up to shift end, or up to the time they said they would work until.
    cap := greatest(w.shift_end, coalesce(r.working_until, w.shift_end));
    activity := least(coalesce(r.last_seen_at, v_last_in), cap);
    when_out := greatest(v_last_in + interval '1 minute', coalesce(r.still_working_at, v_last_in), activity);
    when_out := least(when_out, now());
    if r.still_working_at is not null then
      ev := 'still_working'; why := 'you confirmed you were still working';
    elsif coalesce(r.last_seen_at, v_last_in) < w.shift_end then
      ev := 'last_activity'; why := 'that was your last activity in the app';
    else
      ev := 'shift_end'; why := 'that is when your shift ended';
    end if;
    -- Evidence first: the event's trigger recomputes the day and reads it (overtime only on confirmation).
    update attendance_days set checkout_evidence = ev where user_id = r.user_id and day = r.day;
    insert into attendance_events (org_id, user_id, kind, mode, occurred_at, source, note)
    values (r.org_id, r.user_id, 'clock_out', 'office', when_out, 'auto', 'Auto check-out: no check-out was recorded');
    update attendance_days set missing_checkout = true where user_id = r.user_id and day = r.day;
    update notifications set read_at = now() where user_id = r.user_id and entity_type = 'checkout_reminder' and read_at is null;
    insert into notifications (user_id, kind, priority, title, body, link, entity_type, entity_id, meta)
    values (r.user_id, 'information', 'important', 'We closed your day for ' || to_char(r.day, 'DD Mon'),
            'No check-out was recorded, so the day was closed automatically at ' || to_char(when_out at time zone 'Asia/Kolkata', 'HH24:MI')
              || ' — ' || why || '. Open Attendance to tell us when you actually left.',
            '/attendance', 'auto_checkout', r.user_id, jsonb_build_object('day', r.day, 'evidence', ev));
    n := n + 1;
  end loop;
  return n;
end $function$;

-------------------------------------------------------------------------------- the 10-minute job
-- Unchanged except the check-out block: the reminder cadence replaces the single "Still working?",
-- and the automatic close runs here.
create or replace function public.attendance_cron_tick()
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare r record; b record; c record; s jsonb; n_notin int := 0; n_break int := 0; n_cov int := 0; n_out int := 0; n_closed int := 0;
  t_local time := (now() at time zone 'Asia/Kolkata')::time; d_local date := (now() at time zone 'Asia/Kolkata')::date;
  v_close timestamptz; base timestamptz; v_final boolean; v_title text; v_body text;
begin
  for r in select o.id as org_id from organizations o loop
    s := jsonb_build_object('not_in_alert_minutes', 45, 'break_alert_manager_multiplier', 2) || attendance_org_settings(r.org_id);
    insert into notifications (user_id, kind, title, body, link, entity_type, entity_id)
    select p.id, 'information', 'Forgot to check in?', 'You have not checked in today. If you are working, check in from the clock in the top bar; if you are on leave, apply so your team knows.', '/attendance', 'attendance_missing', p.id
      from profiles p left join shifts sh on sh.id = p.shift_id
     where p.org_id = r.org_id and p.is_active and not p.is_external and p.status in ('active','probation') and (s->>'employee_alerts')::boolean
       and extract(isodow from d_local)::int = any(coalesce(sh.days, '{1,2,3,4,5}'))
       and t_local > coalesce(sh.start_time, time '09:30') + make_interval(mins => (s->>'not_in_alert_minutes')::int)
       and t_local < coalesce(sh.start_time, time '09:30') + interval '4 hours'
       and not exists (select 1 from attendance_days a where a.user_id = p.id and a.day = d_local)
       and not exists (select 1 from leaves l where l.user_id = p.id and l.status = 'approved' and d_local between l.starts_on and l.ends_on)
       and not exists (select 1 from notifications n where n.user_id = p.id and n.entity_type = 'attendance_missing' and n.created_at::date = current_date);
    get diagnostics n_notin = row_count;
    insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
    select p.manager_id, 'information', person_name(p.id) || ' has not checked in', 'No check-in and no approved leave today.', '/workforce', 'attendance_missing_mgr', p.id, p.id
      from profiles p where p.org_id = r.org_id and p.manager_id is not null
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
     where d.org_id = r.org_id and coalesce(d.on_duty_user_id, d.head_id) is not null and t_local between time '08:00' and time '21:00' and extract(isodow from d_local) between 1 and 6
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

-------------------------------------------------------------------------------- review list wording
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
           case when d.auto_closed then 'Closed automatically at ' || to_char(d.last_out at time zone 'Asia/Kolkata', 'HH24:MI') || case d.checkout_evidence when 'still_working' then ' — they confirmed they were still working' when 'last_activity' then ' — their last activity in the app' when 'shift_end' then ' — set to shift end (no confirmation)' else '' end else 'No check-out recorded' end, null
      from d where d.missing_checkout and (d.day < (now() at time zone 'Asia/Kolkata')::date or d.auto_closed)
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
$function$;

-------------------------------------------------------------------------------- summary carries overtime
create or replace function public.attendance_summary(p_from date, p_to date, p_department uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select jsonb_build_object(
    'from', p_from, 'to', p_to,
    'days', (select coalesce(jsonb_agg(jsonb_build_object('day', d.day, 'present', d.present, 'late', d.late, 'remote', d.remote, 'leave', d.leave, 'absent', d.absent, 'avg_minutes', d.avg_minutes, 'overtime_minutes', d.overtime_minutes) order by d.day), '[]')
      from (select a.day, count(*) filter (where a.status not in ('leave','absent')) present, count(*) filter (where a.late) late, count(*) filter (where a.mode = 'remote') remote,
                   count(*) filter (where a.status = 'leave') leave, count(*) filter (where a.status = 'absent') absent, avg(a.minutes_worked) filter (where a.minutes_worked > 0)::int avg_minutes, coalesce(sum(a.overtime_minutes), 0)::int overtime_minutes
              from attendance_days a join profiles p on p.id = a.user_id
             where a.org_id = current_org() and a.day between p_from and p_to and (p_department is null or p.department_id = p_department) and can_see_workforce(p.department_id) group by a.day) d),
    'departments', (select coalesce(jsonb_agg(jsonb_build_object('department_id', dp.id, 'name', dp.name, 'headcount', (select count(*) from profiles x where x.department_id = dp.id and x.is_active and not x.is_external),
        'present_days', (select count(*) from attendance_days a join profiles p on p.id = a.user_id where p.department_id = dp.id and a.day between p_from and p_to and a.status not in ('leave','absent')),
        'late', (select count(*) from attendance_days a join profiles p on p.id = a.user_id where p.department_id = dp.id and a.day between p_from and p_to and a.late),
        'avg_minutes', (select avg(a.minutes_worked)::int from attendance_days a join profiles p on p.id = a.user_id where p.department_id = dp.id and a.day between p_from and p_to and a.minutes_worked > 0),
        'overtime_minutes', (select coalesce(sum(a.overtime_minutes), 0)::int from attendance_days a join profiles p on p.id = a.user_id where p.department_id = dp.id and a.day between p_from and p_to),
        'exceptions', (select count(*) from attendance_exceptions(p_from, p_to, dp.id)))), '[]')
      from departments dp where dp.org_id = current_org() and (p_department is null or dp.id = p_department) and can_see_workforce(dp.id)),
    'patterns', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select * from attendance_patterns(p_from, p_to, p_department) where total >= 3 limit 20) x)
  )
$function$;

-------------------------------------------------------------------------------- grants
revoke all on function public.attendance_day_window(uuid, date) from public, anon, authenticated;
revoke all on function public.attendance_close_at(uuid, date) from public, anon, authenticated;
revoke all on function public.attendance_org_settings(uuid) from public, anon, authenticated;
revoke all on function public.confirm_still_working(int) from public, anon;
grant execute on function public.confirm_still_working(int) to authenticated;
