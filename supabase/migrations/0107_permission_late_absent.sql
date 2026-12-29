-- 0107 — Hourly permissions: an approved permission moves the expected arrival and departure, and
-- does not excuse a day nobody attended.
--   * attendance_recompute(): Late is judged from the end of a permission that covers the start of the
--     day (0105 only hid the exception; the day itself stayed "late").
--   * attendance_exceptions(): only a permission that actually touches the start moves the start, and
--     only one that touches the end moves the end (a morning and an evening one were merged into one
--     span); a permission no longer removes "Absent".
-- No attendance row is rewritten here: days are judged again as they are next recalculated.
-- The two functions are patched in place, and the whole migration stops if any line is not as expected.

-- The time the person is expected from: permissions that cover it push it later, one after another.
create or replace function public.attendance_expected_start(p_user uuid, p_day date, p_start time)
returns time language plpgsql stable security definer set search_path = public as $$
declare t time := p_start; r record;
begin
  for r in select start_time, end_time from hourly_permissions
            where user_id = p_user and day = p_day and status = 'approved' order by start_time loop
    if r.start_time <= t and r.end_time > t then t := r.end_time; end if;
  end loop;
  return t;
end $$;

-- The time the person is expected until: permissions that reach it pull it earlier.
create or replace function public.attendance_expected_end(p_user uuid, p_day date, p_end time)
returns time language plpgsql stable security definer set search_path = public as $$
declare t time := p_end; r record;
begin
  for r in select start_time, end_time from hourly_permissions
            where user_id = p_user and day = p_day and status = 'approved' order by end_time desc loop
    if r.end_time >= t and r.start_time < t then t := r.start_time; end if;
  end loop;
  return t;
end $$;

revoke execute on function public.attendance_expected_start(uuid, date, time) from public, anon, authenticated;
revoke execute on function public.attendance_expected_end(uuid, date, time) from public, anon, authenticated;

do $migration$
declare
  def text;

  procedure_edits text[][];
  i int;
begin
  -- Late flag
  def := pg_get_functiondef('public.attendance_recompute(uuid,date)'::regprocedure);
  if position($a$(wstart + (grace * interval '1 minute'))$a$ in def) = 0 then
    raise exception '0107: attendance_recompute is not as expected';
  end if;
  execute replace(def, $a$(wstart + (grace * interval '1 minute'))$a$,
                       $b$(attendance_expected_start(p_user, p_day, wstart) + (grace * interval '1 minute'))$b$);

  -- Exceptions
  procedure_edits := array[
    [$a$(case when d.perm_start is not null and d.perm_start <= d.start_t then d.perm_end else d.start_t end)$a$,
     $b$attendance_expected_start(d.user_id, d.day, d.start_t)$b$],
    [$a$and not (d.perm_start is not null and d.perm_start <= d.start_t and (d.first_in at time zone 'Asia/Kolkata')::time <= d.perm_end + make_interval(mins => d.grace_m))$a$,
     $b$and (d.perm_start is null or (d.first_in at time zone 'Asia/Kolkata')::time > attendance_expected_start(d.user_id, d.day, d.start_t) + make_interval(mins => d.grace_m))$b$],
    [$a$(case when d.perm_end is not null and d.perm_end >= d.end_t then d.perm_start else d.end_t end)$a$,
     $b$attendance_expected_end(d.user_id, d.day, d.end_t)$b$],
    [$a$and not exists (select 1 from hourly_permissions hp where hp.user_id = p.id and hp.status = 'approved' and hp.day = g::date)$a$,
     $b$$b$]
  ];
  def := pg_get_functiondef('public.attendance_exceptions(date,date,uuid)'::regprocedure);
  for i in 1 .. array_length(procedure_edits, 1) loop
    if position(procedure_edits[i][1] in def) = 0 then
      raise exception '0107: attendance_exceptions is not as expected (edit %)', i;
    end if;
    def := replace(def, procedure_edits[i][1], procedure_edits[i][2]);
  end loop;
  execute def;
end
$migration$;
