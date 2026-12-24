-- 0098 — Leaving early after clocking in: a reported, recorded departure instead of a bare clock-out.
--
-- Until now an afternoon departure was an ordinary clock-out. Leaving more than 30 minutes before shift
-- end made the day an unexplained "Early leave" exception (and, under six hours, a "Short day"), with no
-- reason, no manager involvement and no link to leave. Half-day existed only as a mode picked at clock-in
-- and as a leave request raised separately — nothing connected "I started the day and now have to go".
--
-- leave_early(kind, reason, note) does, in one transaction:
--   * clocks the person out NOW through clock() — the real departure time is recorded either way, so the
--     hours are right before anybody has approved anything;
--   * stamps the day with what they said (kind, reason, note, when);
--   * kind 'short'    — short leave: nothing is deducted, the manager is told at once (notify only);
--     kind 'half_day' — also raises a half-day leave request for today (Casual leave when 0.5 day is
--     left, otherwise Unpaid) that goes through the normal leave approval, and the day follows its outcome.
-- It deliberately leaves attendance_recompute, clock() and every hours calculation unchanged.
--
-- Exceptions: a reported departure is an explanation, not an exception — "Early leave" and "Short day"
-- stay off the list once the departure is noted or approved. While a half-day request is pending, or if it
-- is declined, the day stays on the list with the reason attached so the manager can follow up.

-- ------------------------------------------------------------------ columns
alter table attendance_days
  add column if not exists early_kind text check (early_kind in ('short','half_day')),
  add column if not exists early_reason text check (early_reason in ('medical','family','personal','official','other')),
  add column if not exists early_note text check (char_length(early_note) <= 300),
  add column if not exists early_reported_at timestamptz,
  add column if not exists early_decision text check (early_decision in ('noted','pending','approved','declined')),
  add column if not exists early_leave_id uuid references leaves(id) on delete set null;

comment on column attendance_days.early_kind is 'Self-reported early departure (leave_early): short | half_day.';
comment on column attendance_days.early_decision is 'noted = short leave (manager told, no approval) · pending/approved/declined follow the linked half-day leave request.';

create or replace function early_reason_label(p text) returns text
language sql immutable set search_path = public as $$
  select case p when 'medical' then 'Medical' when 'family' then 'Family emergency' when 'personal' then 'Personal' when 'official' then 'Official work outside' when 'other' then 'Other' end
$$;

-- ------------------------------------------------------------------ the action
create or replace function leave_early(p_kind text, p_reason text, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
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
  v_hm := to_char(v_out at time zone 'Asia/Kolkata', 'HH24:MI');

  -- 2. A half-day request, through the normal leave workflow.
  if p_kind = 'half_day' then
    select b.leave_type_id into v_type from my_leave_balances(me) b where b.code = 'CL' and coalesce(b.remaining, 0) >= 0.5;
    if v_type is null then select lt.id into v_type from leave_types lt where lt.org_id = p.org_id and lt.code = 'LWP' and lt.active; end if;
    insert into leaves (org_id, user_id, starts_on, ends_on, kind, leave_type_id, half_day, days, note)
    values (p.org_id, me, ad.day, ad.day, 'half_day', v_type, true, 0.5,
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
end $$;

revoke execute on function leave_early(text, text, text), early_reason_label(text) from public, anon;
grant execute on function leave_early(text, text, text), early_reason_label(text) to authenticated;

-- ------------------------------------------- the half-day request's outcome → the day
create or replace function leaves_sync_early() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update attendance_days
     set early_decision = case when new.status = 'approved' then 'approved' when new.status in ('rejected','changes_requested') then 'declined' else 'pending' end
   where early_leave_id = new.id;
  return null;
end $$;
revoke execute on function leaves_sync_early() from public, anon, authenticated;

drop trigger if exists leaves_sync_early on leaves;
create trigger leaves_sync_early after update of status on leaves
  for each row when (old.status is distinct from new.status) execute function leaves_sync_early();

-- ------------------------------------------------- exceptions: a reported departure explains itself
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
           (a.last_out is not null and exists (select 1 from attendance_events e where e.user_id = a.user_id and e.kind = 'clock_out' and e.source = 'auto' and e.occurred_at = a.last_out)) as auto_closed,
           -- 0098: the person said why they left early and it is accounted for (noted, or the half day was approved)
           (a.early_reported_at is not null and a.early_decision in ('noted','approved')) as early_ok
      from attendance_days a join people p on p.id = a.user_id left join shifts sh on sh.id = p.shift_id
     where a.day between p_from and p_to
  )
  select * from (
    select d.user_id, d.full_name, d.dept_id, d.day, 'late', 'Arrived ' || to_char(d.first_in at time zone 'Asia/Kolkata', 'HH24:MI'),
           greatest(0, round(extract(epoch from ((d.first_in at time zone 'Asia/Kolkata')::time - d.start_t)) / 60))::int
      from d where d.late and extract(isodow from d.day)::int = any(d.wdays)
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
       and (d.last_out at time zone 'Asia/Kolkata')::time < d.end_t - make_interval(mins => (s.j->>'early_leave_minutes')::int)
    union all
    select d.user_id, d.full_name, d.dept_id, d.day, 'missing_checkout',
           case when d.auto_closed then 'Closed automatically at ' || to_char(d.last_out at time zone 'Asia/Kolkata', 'HH24:MI') || case d.checkout_evidence when 'still_working' then ' — they confirmed they were still working' when 'last_activity' then ' — their last activity in the app' when 'shift_end' then ' — set to shift end (no confirmation)' else '' end else 'No check-out recorded' end, null
      from d where d.missing_checkout and (d.day < (now() at time zone 'Asia/Kolkata')::date or d.auto_closed)
    union all
    select d.user_id, d.full_name, d.dept_id, d.day, 'short_day', (d.minutes_worked / 60) || 'h ' || (d.minutes_worked % 60) || 'm worked', d.minutes_worked
      from d, s
     where d.last_out is not null and not d.auto_closed and not d.early_ok and coalesce(d.mode, '') <> 'half_day' and d.status not in ('leave','absent') and extract(isodow from d.day)::int = any(d.wdays)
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
