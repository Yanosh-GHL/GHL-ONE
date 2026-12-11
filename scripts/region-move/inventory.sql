-- ============================================================================================
-- Region move — inventory of one database. READ-ONLY: every statement is a SELECT.
--
-- Run against Seoul and against Mumbai, then `run.sh compare` diffs the two files. Every line is
-- "<section>|<object>|<facts>", sorted, so a difference names exactly what is missing or changed.
--
--   rows        exact row count of every table in public / auth / storage / cron / migrations
--   rls         row-level security on/forced, per public table
--   policy      every policy in public and storage (command, roles, md5 of its expressions)
--   tpriv       what anon / authenticated may do to every public table
--   fpriv       whether anon / authenticated may execute every public function
--   func        every public function (security definer, config, md5 of its body)
--   trigger     every user trigger in public / auth / storage (enabled flag, md5 of definition)
--   pub         every table in the supabase_realtime publication
--   cron        every scheduled job (schedule, active, md5 of command)
--   bucket      every storage bucket (public, size limit, mime types)
--   files       object count and total bytes per bucket (the metadata rows)
--   ext         installed extensions (versions may legitimately differ — informational)
--   roleset     role settings (statement_timeout, pgrst.*, …)
--   defacl      default privileges for objects created in public
-- ============================================================================================

with t as (
  select n.nspname, c.relname
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where c.relkind in ('r', 'p')
     and n.nspname in ('public', 'auth', 'storage', 'cron', 'supabase_migrations')
)
select 'rows|' || nspname || '.' || relname || '|' ||
       (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', nspname, relname), false, true, '')))[1]::text
  from t
union all
select 'rls|public.' || c.relname || '|' || c.relrowsecurity || ',' || c.relforcerowsecurity
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relkind in ('r', 'p')
union all
select 'policy|' || schemaname || '.' || tablename || '.' || policyname || '|' || cmd || ',' || permissive || ',' || roles::text || ',' ||
       md5(coalesce(qual, '') || '#' || coalesce(with_check, ''))
  from pg_policies where schemaname in ('public', 'storage')
union all
select 'tpriv|public.' || c.relname || '|' || r.rolname || ':' ||
       has_table_privilege(r.rolname, c.oid, 'SELECT')::int || has_table_privilege(r.rolname, c.oid, 'INSERT')::int ||
       has_table_privilege(r.rolname, c.oid, 'UPDATE')::int || has_table_privilege(r.rolname, c.oid, 'DELETE')::int
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  cross join (values ('anon'), ('authenticated')) r(rolname)
 where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm')
union all
select 'fpriv|' || p.oid::regprocedure::text || '|' || r.rolname || ':' || has_function_privilege(r.rolname, p.oid, 'EXECUTE')::int
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  cross join (values ('anon'), ('authenticated')) r(rolname)
 where n.nspname = 'public'
union all
select 'func|' || p.oid::regprocedure::text || '|' || p.prosecdef || ',' || coalesce(array_to_string(p.proconfig, ';'), '') || ',' || md5(replace(p.prosrc, chr(13), ''))  -- line endings ignored: SQL pasted from Windows carries CR
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
union all
select 'trigger|' || tg.tgrelid::regclass::text || '.' || tg.tgname || '|' || tg.tgenabled::text || ',' || md5(pg_get_triggerdef(tg.oid))
  from pg_trigger tg join pg_class c on c.oid = tg.tgrelid join pg_namespace n on n.oid = c.relnamespace
 where not tg.tgisinternal and n.nspname in ('public', 'auth', 'storage')
union all
select 'pub|' || schemaname || '.' || tablename || '|'
  from pg_publication_tables where pubname = 'supabase_realtime'
union all
select 'cron|' || jobname || '|' || schedule || '|' || active || '|' || md5(command)
  from cron.job
union all
select 'bucket|' || id || '|' || public || ',' || coalesce(file_size_limit::text, '') || ',' || coalesce(allowed_mime_types::text, '')
  from storage.buckets
union all
select 'files|' || bucket_id || '|' || count(*) || ' objects,' || coalesce(sum((metadata ->> 'size')::bigint), 0) || ' bytes'
  from storage.objects group by bucket_id
union all
select 'ext|' || extname || '|' || extversion from pg_extension
union all
select 'roleset|' || r.rolname || '|' || array_to_string(s.setconfig, ';')
  from pg_db_role_setting s join pg_roles r on r.oid = s.setrole
 where r.rolname in ('anon', 'authenticated', 'authenticator', 'service_role', 'postgres')
union all
select 'defacl|' || pg_get_userbyid(d.defaclrole) || ',' || d.defaclobjtype::text || '|' || d.defaclacl::text
  from pg_default_acl d join pg_namespace n on n.oid = d.defaclnamespace
 where n.nspname = 'public'
order by 1;

-- completion marker: compare refuses a file without it, so a query that failed half-way can never read as identical
select 'end|complete';
