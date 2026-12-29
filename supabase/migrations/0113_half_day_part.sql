-- 0113: half-day leave says which half; the shift's midpoint divides it.
alter table public.leaves add column if not exists half_day_part text check (half_day_part in ('first','second'));

create or replace function public.half_day_split(p_user uuid, p_day date) returns time
 language sql stable security definer set search_path to 'public' as $$
  select w.start_time + make_interval(secs => (extract(epoch from (w.end_time - w.start_time))
         + case when w.end_time <= w.start_time then 86400 else 0 end) / 2)
    from work_shift_on(p_user, p_day) w
$$;
revoke all on function public.half_day_split(uuid, date) from public, anon, authenticated;

create or replace function public.has_half_leave(p_user uuid, p_day date, p_part text) returns boolean
 language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from leaves l where l.user_id = p_user and l.status = 'approved' and l.half_day
                   and l.half_day_part is not null and l.starts_on = p_day and (p_part is null or l.half_day_part = p_part))
$$;
revoke all on function public.has_half_leave(uuid, date, text) from public, anon, authenticated;

-- The apply form shows the person their own dividing time.
create or replace function public.my_half_day_split(p_day date) returns time
 language sql stable security definer set search_path to 'public' as $$
  select half_day_split(auth.uid(), p_day)
$$;
revoke all on function public.my_half_day_split(date) from public, anon;
grant execute on function public.my_half_day_split(date) to authenticated;

CREATE OR REPLACE FUNCTION public.attendance_expected_start(p_user uuid, p_day date, p_start time without time zone)
 RETURNS time without time zone
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare t time := p_start; r record;
begin
  -- approved first-half leave: expected from the middle of the shift
  if has_half_leave(p_user, p_day, 'first') then t := greatest(t, half_day_split(p_user, p_day)); end if;
  for r in select start_time, end_time from hourly_permissions
            where user_id = p_user and day = p_day and status = 'approved' order by start_time loop
    if r.start_time <= t and r.end_time > t then t := r.end_time; end if;
  end loop;
  return t;
end $function$;

CREATE OR REPLACE FUNCTION public.attendance_expected_end(p_user uuid, p_day date, p_end time without time zone)
 RETURNS time without time zone
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare t time := p_end; r record;
begin
  -- approved second-half leave: free to leave from the middle of the shift
  if has_half_leave(p_user, p_day, 'second') then t := least(t, half_day_split(p_user, p_day)); end if;
  for r in select start_time, end_time from hourly_permissions
            where user_id = p_user and day = p_day and status = 'approved' order by end_time desc loop
    if r.end_time >= t and r.start_time < t then t := r.start_time; end if;
  end loop;
  return t;
end $function$;

CREATE OR REPLACE FUNCTION public.attendance_recompute(p_user uuid, p_day date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  e record; open_in timestamptz; open_break timestamptz; worked int := 0; brk int := 0; fin timestamptz; lout timestamptz; md text; o uuid; lout_auto boolean := false;
  wstart time; grace int; late_flag boolean := false; st text;
  cfg jsonb; ot int := 0; ot_from date; planned int; is_working_day boolean; prev_evidence text; prev_ot int;
begin
  select org_id into o from profiles where id = p_user;
  select coalesce((settings->'working_hours'->>'start')::time, time '09:30'), coalesce((settings->'attendance'->>'grace_minutes')::int, 15)
    into wstart, grace from organizations where id = o;
  wstart := coalesce((select w.start_time from work_shift_on(p_user, p_day) w), wstart);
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
    delete from attendance_days where user_id = p_user and day = p_day and status not in ('leave','absent') and corrected_by is null;
    return;
  end if;
  late_flag := (fin at time zone 'Asia/Kolkata')::time > (attendance_expected_start(p_user, p_day, wstart) + (grace * interval '1 minute'));
  st := case when md = 'half_day' then 'half_day' when md in ('remote','field','travel','training') then md when late_flag then 'late' else 'present' end;

  -- Overtime (0093). Days before overtime_from keep whatever is stored (0), so recomputing history
  -- changes nothing.
  select checkout_evidence, overtime_minutes into prev_evidence, prev_ot from attendance_days where user_id = p_user and day = p_day;
  cfg := attendance_org_settings(o);
  ot_from := coalesce(nullif(cfg->>'overtime_from', '')::date, date '2026-12-15');
  if p_day >= ot_from then
    select w.planned_minutes, w.working_day into planned, is_working_day from attendance_day_window(p_user, p_day) w;
    if not coalesce(is_working_day, true) then planned := 0;
    elsif md = 'half_day' or has_half_leave(p_user, p_day, null) then planned := coalesce(planned, 0) / 2;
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
    minutes_break = excluded.minutes_break, mode = excluded.mode,
    status = case when attendance_days.corrected_by is not null then attendance_days.status else excluded.status end,
    late = excluded.late, missing_checkout = excluded.missing_checkout,
    overtime_minutes = excluded.overtime_minutes,
    -- evidence describes an automatic close; it means nothing once the person closed the day themselves
    checkout_evidence = case when lout_auto then attendance_days.checkout_evidence else null end,
    -- a day the person closed themselves starts any later reminder cycle from scratch
    reminders_sent   = case when lout is not null and not lout_auto then 0 else attendance_days.reminders_sent end,
    last_reminder_at = case when lout is not null and not lout_auto then null else attendance_days.last_reminder_at end,
    final_notice_at  = case when lout is not null and not lout_auto then null else attendance_days.final_notice_at end;
end $function$;

CREATE OR REPLACE FUNCTION public.attendance_exceptions(p_from date, p_to date, p_department uuid DEFAULT NULL::uuid)
 RETURNS TABLE(user_id uuid, full_name text, department_id uuid, day date, kind text, detail text, minutes integer)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  with s as (select (attendance_settings()) as j),
  people as (select p.* from profiles p where p.org_id = current_org() and p.is_active and not p.is_external and (p_department is null or p.department_id = p_department)
              and (can_see_workforce(p.department_id) and (is_manager_plus() or has_admin_perm('attendance.manage') or is_hr() or p.department_id = current_department() or p.id = auth.uid()) or p.id = auth.uid())),
  d as (
    select a.*, p.full_name, p.department_id as dept_id,
           coalesce(sh.days, '{1,2,3,4,5,6}') as wdays, (select w.end_time from work_shift_on(a.user_id, a.day) w) as end_t,
           (select w.start_time from work_shift_on(a.user_id, a.day) w) as start_t,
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
    select d.user_id, d.full_name, d.dept_id, d.day, 'late', 'Arrived ' || to_char(d.first_in at time zone 'Asia/Kolkata', 'FMHH12:MI AM'),
           greatest(0, round(extract(epoch from ((d.first_in at time zone 'Asia/Kolkata')::time - attendance_expected_start(d.user_id, d.day, d.start_t))) / 60))::int
      from d where d.late and extract(isodow from d.day)::int = any(d.wdays) and not is_company_holiday(d.org_id, d.day)
       and (d.perm_start is null or (d.first_in at time zone 'Asia/Kolkata')::time > attendance_expected_start(d.user_id, d.day, d.start_t) + make_interval(mins => d.grace_m))
    union all
    select d.user_id, d.full_name, d.dept_id, d.day, 'early_leave',
           'Left ' || to_char(d.last_out at time zone 'Asia/Kolkata', 'FMHH12:MI AM')
             || case when d.early_reported_at is not null
                     then ' · ' || early_reason_label(d.early_reason) || coalesce(' — ' || d.early_note, '')
                          || case d.early_decision when 'pending' then ' · half-day request awaiting approval' when 'declined' then ' · half-day request declined' else '' end
                     else '' end,
           round(extract(epoch from (attendance_expected_end(d.user_id, d.day, d.end_t) - (d.last_out at time zone 'Asia/Kolkata')::time)) / 60)::int
      from d, s
     where d.last_out is not null and not d.auto_closed and not d.early_ok and coalesce(d.mode, '') <> 'half_day' and extract(isodow from d.day)::int = any(d.wdays)
       and not is_company_holiday(d.org_id, d.day)
       and (d.last_out at time zone 'Asia/Kolkata')::time < attendance_expected_end(d.user_id, d.day, d.end_t) - make_interval(mins => (s.j->>'early_leave_minutes')::int)
    union all
    select d.user_id, d.full_name, d.dept_id, d.day, 'missing_checkout',
           case when d.auto_closed then 'Closed automatically at ' || to_char(d.last_out at time zone 'Asia/Kolkata', 'FMHH12:MI AM') || case d.checkout_evidence when 'still_working' then ' — they confirmed they were still working' when 'last_activity' then ' — their last activity in the app' when 'shift_end' then ' — set to shift end (no confirmation)' else '' end else 'No check-out recorded' end, null
      from d where d.missing_checkout and (d.day < (now() at time zone 'Asia/Kolkata')::date or d.auto_closed)
    union all
    select d.user_id, d.full_name, d.dept_id, d.day, 'short_day', (d.minutes_worked / 60) || 'h ' || (d.minutes_worked % 60) || 'm worked', d.minutes_worked
      from d, s
     where d.last_out is not null and not d.auto_closed and not d.early_ok and coalesce(d.mode, '') <> 'half_day' and d.status not in ('leave','absent') and extract(isodow from d.day)::int = any(d.wdays)
       and not is_company_holiday(d.org_id, d.day)
       and (d.minutes_worked + d.perm_mins) < (s.j->>'short_day_minutes')::int / case when has_half_leave(d.user_id, d.day, null) then 2 else 1 end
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
       
       and not is_company_holiday(p.org_id, g::date)
       and p.created_at < g
  ) x order by day desc, full_name
$function$;

CREATE OR REPLACE FUNCTION public.leave_before_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare direct boolean := auth.uid() is not null and pg_trigger_depth() = 1; lt leave_types%rowtype; alloc numeric; taken numeric;
begin
  if tg_op = 'INSERT' then
    if direct then
      new.status := 'pending'; new.manager_decision := null; new.hr_decision := null; new.decided_by := null; new.decided_at := null;
      new.manager_id := (select manager_id from profiles where id = new.user_id);
    else
      new.manager_id := coalesce(new.manager_id, (select manager_id from profiles where id = new.user_id));
    end if;
    if new.leave_type_id is null then
      new.leave_type_id := (select id from leave_types where org_id = new.org_id and code = 'CL' and active limit 1);
    end if;
    if new.half_day then
      new.ends_on := new.starts_on; new.days := 0.5;
      if direct and new.half_day_part is null then raise exception 'Choose first half or second half.'; end if;
    else
      new.half_day_part := null;
      new.days := leave_days_for(new.user_id, new.starts_on, new.ends_on, false);
      if new.days <= 0 then
        raise exception 'Those dates are company holidays or days off — there is nothing to take leave for';
      end if;
    end if;
    if direct then
      if exists (select 1 from leaves l where l.user_id = new.user_id and l.status in ('pending','approved')
                   and l.starts_on <= new.ends_on and l.ends_on >= new.starts_on and not (l.half_day and new.half_day and coalesce(l.half_day_part <> new.half_day_part, false))) then
        raise exception 'You already have leave covering some of those dates.';
      end if;
      select * into lt from leave_types where id = new.leave_type_id and org_id = new.org_id;
      if lt.id is not null and (lt.annual_quota > 0 or lt.code = 'CO') then
        select coalesce((select allocated from leave_balances b where b.user_id = new.user_id and b.leave_type_id = lt.id and b.year = extract(year from new.starts_on)::int), lt.annual_quota) into alloc;
        select coalesce(sum(days), 0) into taken from leaves l where l.user_id = new.user_id and l.leave_type_id = lt.id and l.status in ('pending','approved') and extract(year from l.starts_on) = extract(year from new.starts_on);
        if taken + new.days > alloc then
          raise exception 'Not enough %: % of % day(s) left. Choose unpaid leave for the rest.', lower(lt.name), greatest(alloc - taken, 0), alloc;
        end if;
      end if;
    end if;
    return new;
  end if;

  if direct then
    if auth.uid() = new.user_id then
      -- The requester may withdraw, and prepare a handover or edit their note. Nothing else.
      if new.manager_decision is distinct from old.manager_decision then raise exception 'You cannot decide your own leave request'; end if;
      if (new.user_id, new.org_id, new.starts_on, new.ends_on, new.days, new.half_day, new.half_day_part, new.leave_type_id, new.manager_id, new.decided_by, new.decided_at)
         is distinct from (old.user_id, old.org_id, old.starts_on, old.ends_on, old.days, old.half_day, old.half_day_part, old.leave_type_id, old.manager_id, old.decided_by, old.decided_at) then
        raise exception 'A submitted leave request cannot be changed. Withdraw it and apply again.';
      end if;
      if new.status is distinct from old.status and not (old.status = 'pending' and new.status = 'rejected') then
        raise exception 'You cannot decide your own leave request';
      end if;
    else
      if (new.user_id, new.starts_on, new.ends_on, new.days, new.half_day, new.half_day_part) is distinct from (old.user_id, old.starts_on, old.ends_on, old.days, old.half_day, old.half_day_part) then
        raise exception 'The dates of a leave request cannot be changed.';
      end if;
      if new.status is distinct from old.status or new.manager_decision is distinct from old.manager_decision then
        if not coalesce(is_manager_plus() or old.manager_id = auth.uid() or is_manager_of(old.user_id), false) then
          raise exception 'Only the manager can decide this request.';
        end if;
        -- an older screen writes the status alone; treat that as the manager's decision
        if new.manager_decision is not distinct from old.manager_decision and new.status in ('approved','rejected') then
          new.manager_decision := new.status;
        end if;
      end if;
    end if;
  end if;
  new.hr_decision := old.hr_decision;
  if new.manager_decision is distinct from old.manager_decision then
    if new.manager_decision = 'approved' then new.status := 'approved';
    elsif new.manager_decision in ('rejected','changes_requested') then new.status := new.manager_decision;
    end if;
    if new.manager_decision is not null then new.decided_by := auth.uid(); new.decided_at := now(); end if;
  end if;
  return new;
end $function$;

CREATE OR REPLACE FUNCTION public.leave_early(p_kind text, p_reason text, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  me uuid := auth.uid();
  p profiles%rowtype;
  ad attendance_days%rowtype;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_out timestamptz;
  v_hm text;
  v_leave uuid;
  v_type uuid;
  v_text text;
  head uuid;
  who uuid;
  told uuid[] := '{}';
begin
  if me is null then raise exception 'Sign in first'; end if;
  if coalesce(p_kind, '') not in ('short','half_day') then raise exception 'Choose short leave or half-day leave'; end if;
  if coalesce(p_reason, '') not in ('medical','family','personal','official','other') then raise exception 'Choose a reason'; end if;
  if p_reason = 'other' and v_note is null then raise exception 'Add a short note when the reason is Other'; end if;
  if char_length(coalesce(v_note, '')) > 300 then raise exception 'Keep the note under 300 characters'; end if;

  -- Same lock clock() takes, so this and a clock-out from another tab cannot both pass their checks.
  perform pg_advisory_xact_lock(hashtextextended('ghl.clock:' || me::text, 0));

  select * into p from profiles where id = me;
  if not found or not coalesce(p.is_active, false) then raise exception 'Your account is not active'; end if;

  select * into ad from attendance_days
   where user_id = me and first_in is not null and last_out is null
     and day >= (now() at time zone 'Asia/Kolkata')::date - 1
   order by day desc limit 1;
  if not found then raise exception 'You are not clocked in, so there is nothing to leave early from'; end if;
  if ad.early_reported_at is not null then raise exception 'You have already reported leaving early today'; end if;

  if p_kind = 'half_day' and exists (select 1 from leaves l where l.user_id = me and l.status in ('pending','approved') and ad.day between l.starts_on and l.ends_on) then
    raise exception 'You already have leave covering today. Ask your manager if that is wrong';
  end if;

  -- 1. The departure itself. clock() records the real time and recomputes the day.
  perform clock('clock_out', coalesce(ad.mode, 'office'),
                'Left early — ' || early_reason_label(p_reason) || coalesce(': ' || v_note, ''), null, 'web');
  select max(occurred_at) into v_out from attendance_events where user_id = me and kind = 'clock_out';
  v_hm := to_char(v_out at time zone 'Asia/Kolkata', 'FMHH12:MI AM');

  -- 2. A half-day request, through the normal leave workflow.
  if p_kind = 'half_day' then
    select b.leave_type_id into v_type from my_leave_balances(me) b where b.code = 'CL' and coalesce(b.remaining, 0) >= 0.5;
    if v_type is null then select lt.id into v_type from leave_types lt where lt.org_id = p.org_id and lt.code = 'LWP' and lt.active; end if;
    insert into leaves (org_id, user_id, starts_on, ends_on, kind, leave_type_id, half_day, half_day_part, days, note)
    values (p.org_id, me, ad.day, ad.day, 'half_day', v_type, true, 'second', 0.5,
            'Left early at ' || v_hm || ' — ' || early_reason_label(p_reason) || coalesce(': ' || v_note, ''))
    returning id into v_leave;
  end if;

  -- 3. Stamp the day (recompute's upsert never touches these columns).
  update attendance_days
     set early_kind = p_kind, early_reason = p_reason, early_note = v_note, early_reported_at = now(),
         early_decision = case when p_kind = 'half_day' then 'pending' else 'noted' end, early_leave_id = v_leave
   where user_id = me and day = ad.day;

  -- 4. Tell the people who need to know. A half-day request is announced by the leave workflow itself
  --    (leave_notify), with the reason in its note, so only short leave needs a message here.
  if p_kind = 'short' then
    select d.head_id into head from departments d where d.id = p.department_id;
    foreach who in array array_remove(array[p.manager_id, case when head is distinct from p.manager_id then head end], null) loop
      if who <> me and not (who = any(told)) and exists (select 1 from profiles x where x.id = who and x.is_active) then
        insert into notifications (user_id, org_id, kind, priority, title, body, link, entity_type, entity_id, actor_id)
        values (who, p.org_id, 'information', 'normal', p.full_name || ' left early at ' || v_hm,
                early_reason_label(p_reason) || coalesce(' — ' || v_note, '') || ' · short leave, no balance used',
                '/attendance?tab=team', 'attendance_early_leave', me, me);
        told := told || who;
      end if;
    end loop;
  end if;

  v_text := ad.day::text || ' left ' || v_hm || ' (' || p_kind || ', ' || p_reason || ')';
  insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary, new_value)
  values (p.org_id, me, 'attendance.left_early', 'profile', me, v_text,
          jsonb_build_object('kind', p_kind, 'reason', p_reason, 'note', v_note, 'leave_id', v_leave, 'notified', to_jsonb(told)));

  return jsonb_build_object('ok', true, 'day', ad.day, 'left_at', v_out, 'kind', p_kind, 'leave_id', v_leave);
end $function$;

-- A decision made after someone has clocked in re-judges that day.
create or replace function public.leave_half_day_recompute() returns trigger
 language plpgsql security definer set search_path to 'public' as $$
begin
  if new.half_day and new.starts_on <= (now() at time zone 'Asia/Kolkata')::date then
    perform attendance_recompute(new.user_id, new.starts_on);
  end if;
  return null;
end $$;
revoke all on function public.leave_half_day_recompute() from public, anon, authenticated;
drop trigger if exists leaves_half_day_recompute on public.leaves;
create trigger leaves_half_day_recompute after insert or update of status on public.leaves
  for each row execute function public.leave_half_day_recompute();
