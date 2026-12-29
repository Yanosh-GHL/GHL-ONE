-- Times written into messages (notifications, errors, history, search) use the 12-hour clock.
-- Only the display format changes. work_schedule_info and set_department_schedule are left alone:
-- their HH24 values are data the app reads, not text people see.
do $$
declare r record;
begin
  for r in
    select p.oid from pg_proc p
     where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
       and p.prosrc like '%HH24:MI%'
       and p.proname not in ('work_schedule_info', 'set_department_schedule')
  loop
    execute replace(pg_get_functiondef(r.oid), 'HH24:MI', 'FMHH12:MI AM');
  end loop;
end $$;
