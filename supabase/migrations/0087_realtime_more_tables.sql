-- 0087 — publish the tables the live-sync layer (LiveDataProvider) listens to but Realtime did not send.
--
-- attendance_days: a manager's status correction (correct_attendance) changes only this table, so the
--   person's calendar never heard about it.
-- meetings: MeetingsClient has subscribed to meetings since the sixth test report, but the table was
--   never in the publication, so that subscription received nothing.
-- ideas: the Ideas board showed a new idea or vote only after a reload.
-- Realtime applies each table's RLS to every subscriber, so publishing grants nobody anything new.
do $$
declare t text;
begin
  foreach t in array array['attendance_days', 'meetings', 'ideas'] loop
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
