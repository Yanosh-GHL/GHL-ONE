-- 0096 — Archiving or restoring a project is recorded in the audit trail.
--
-- Before: only `project.created` was audited, so when a project disappeared from the active list
-- (TranzLife_site_dev, archived 7 minutes after it was created on 2026-11-23) nothing said who did it.
-- Now: an AFTER UPDATE OF archived trigger writes `project.archived` / `project.restored` with the
-- actor (actor_label is stamped by audit_logs' own BEFORE INSERT trigger, 0044). Grants nothing:
-- who may archive or restore is unchanged (projects_update: manager+, owner or creator).

create or replace function public.project_archive_audit()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if new.archived is distinct from old.archived then
    insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, project_id, summary)
    values (new.org_id, auth.uid(),
            case when new.archived then 'project.archived' else 'project.restored' end,
            'project', new.id, new.id, new.name);
  end if;
  return new;
end $function$;

drop trigger if exists projects_archive_audit on public.projects;
create trigger projects_archive_audit after update of archived on public.projects
  for each row execute function public.project_archive_audit();

-- A trigger function needs no EXECUTE grant for its trigger to fire (0068).
revoke execute on function public.project_archive_audit() from public, anon, authenticated;
