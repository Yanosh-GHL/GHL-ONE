-- 0085 — remove the two automatic clock-outs the 10 Dec database move left behind.
--
-- On 10 Dec two people clocked out on the old Netlify site after the cut-over (18:36 IST); those
-- clock-outs were copied into this database on 11 Dec. Meanwhile the nightly job, seeing no
-- clock-out here, had already closed both sessions at 17:47 (their last activity before the move).
-- Each day therefore has an automatic clock-out followed by a real one with no clock-in between:
-- the automatic one is provably wrong. Their hours were patched by hand on 11 Dec, but any later
-- recompute of the day would bring the wrong figure back. Removing the automatic event makes the
-- events themselves correct, so a recompute gives the right answer.
--
-- Selected by condition, not by id, so it touches exactly the rows with that shape and is
-- idempotent: an automatic clock-out followed (within 16 h, no clock-in between) by a clock-out
-- the person recorded. Backed up to archive first. The hand-correction note on the day is kept.

create table if not exists archive.attendance_events_20261212 (like public.attendance_events including all);
create table if not exists archive.attendance_days_20261212 (like public.attendance_days including all);

create temp table _artifacts as
select e.id, e.user_id, attendance_work_day(e.user_id, e.occurred_at, e.kind) as work_day, e.occurred_at, e.org_id, nx.occurred_at as real_out
  from attendance_events e
  join lateral (select x.occurred_at, x.kind, x.source from attendance_events x
                 where x.user_id = e.user_id and x.occurred_at > e.occurred_at and x.kind in ('clock_in','clock_out')
                 order by x.occurred_at limit 1) nx on true
 where e.kind = 'clock_out' and e.source = 'auto'
   and nx.kind = 'clock_out' and nx.source <> 'auto' and nx.occurred_at - e.occurred_at < interval '16 hours';

insert into archive.attendance_events_20261212 select e.* from attendance_events e where e.id in (select id from _artifacts) on conflict do nothing;
insert into archive.attendance_days_20261212 select a.* from attendance_days a where (a.user_id, a.day) in (select user_id, work_day from _artifacts) on conflict do nothing;

delete from attendance_events where id in (select id from _artifacts);

do $$
declare r record;
begin
  for r in select * from _artifacts loop
    perform attendance_recompute(r.user_id, r.work_day);
    insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary, old_value, new_value)
    values (r.org_id, null, 'attendance.move_artifact_removed', 'profile', r.user_id,
            r.work_day::text || ': removed automatic check-out ' || to_char(r.occurred_at at time zone 'Asia/Kolkata', 'HH24:MI')
              || ' (database move); real check-out ' || to_char(r.real_out at time zone 'Asia/Kolkata', 'HH24:MI') || ' kept',
            jsonb_build_object('event_id', r.id, 'occurred_at', r.occurred_at, 'source', 'auto'),
            jsonb_build_object('real_out', r.real_out));
  end loop;
end $$;
drop table _artifacts;
