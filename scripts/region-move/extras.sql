-- ============================================================================================
-- Region move — what Supabase's standard dump leaves out. READ-ONLY on the source: it only
-- SELECTs, and its OUTPUT is the SQL to run on the target (run.sh writes it to extras-out.sql).
--
-- The CLI's schema dump excludes the `auth` and `storage` schemas wholesale, because the platform
-- owns them. But this project put its own objects there:
--   * triggers on auth.users — `on_auth_user_created` (handle_new_user: every sign-up becomes a
--     profile) and `on_auth_email_confirmed` (registration_announce). Without them a sign-up on the
--     new project creates an account with no profile.
--   * policies on storage.objects — who may read / upload / delete in files, chat, hr, live and
--     avatars. Without them file access breaks.
-- A trigger is ours when its function lives in `public`; the platform's own triggers call
-- functions in `storage` / `auth` and already exist on the new project.
-- ============================================================================================

select string_agg(stmt, E'\n' order by ord, name) from (
  select 1 as ord, tg.tgname::text as name,
         regexp_replace(pg_get_triggerdef(tg.oid), '^CREATE TRIGGER', 'CREATE OR REPLACE TRIGGER') || ';' as stmt
    from pg_trigger tg
    join pg_class c on c.oid = tg.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
    join pg_proc p on p.oid = tg.tgfoid
    join pg_namespace pn on pn.oid = p.pronamespace
   where not tg.tgisinternal
     and n.nspname in ('auth', 'storage')
     and pn.nspname = 'public'
  union all
  select 2, policyname::text,
         format('DROP POLICY IF EXISTS %I ON %I.%I;', policyname, schemaname, tablename) || E'\n' ||
         format('CREATE POLICY %I ON %I.%I AS %s FOR %s TO %s%s%s;',
                policyname, schemaname, tablename, permissive, cmd,
                (select string_agg(quote_ident(r), ', ') from unnest(roles) r),
                case when qual is not null then ' USING (' || qual || ')' else '' end,
                case when with_check is not null then ' WITH CHECK (' || with_check || ')' else '' end)
    from pg_policies
   where schemaname = 'storage'
) s;
