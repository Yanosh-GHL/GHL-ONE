-- 0086 — recomputing a day keeps "missing check-out" on a day closed automatically.
--
-- attendance_auto_checkout() closes a forgotten day with a source='auto' clock-out and sets
-- missing_checkout = true. attendance_recompute() derived the flag only from "is there a last
-- clock-out", so any later recompute of that day (a new event, a correction of something else)
-- silently cleared it — measured: all 248 automatically closed days would lose the flag on a
-- recompute while every hour figure stayed identical. The flag now stays true while the day's
-- last clock-out is the automatic one. correct_checkout_time() turns that event into
-- source='correction' before recomputing, so a real correction still clears it.
-- Changes no stored row by itself.
create or replace function attendance_recompute(p_user uuid, p_day date) returns void
language plpgsql security definer set search_path = public as $$
declare
  e record; open_in timestamptz; open_break timestamptz; worked int := 0; brk int := 0; fin timestamptz; lout timestamptz; md text; o uuid; lout_auto boolean := false;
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
  insert into attendance_days (org_id, user_id, day, first_in, last_out, minutes_worked, minutes_break, mode, status, late, missing_checkout)
  values (o, p_user, p_day, fin, lout, greatest(worked - brk, 0), brk, md, st, late_flag, lout is null or lout_auto)
  on conflict (user_id, day) do update set first_in = excluded.first_in, last_out = excluded.last_out, minutes_worked = excluded.minutes_worked,
    minutes_break = excluded.minutes_break, mode = excluded.mode, status = excluded.status, late = excluded.late, missing_checkout = excluded.missing_checkout;
end $$;
