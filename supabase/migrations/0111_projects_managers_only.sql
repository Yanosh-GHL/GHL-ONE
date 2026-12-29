-- Only managers and above create projects, and deleting a project is recorded.
--
-- A trigger rather than a policy: create_project_from_template, convert_channel_to_project and
-- board_to_project are SECURITY DEFINER, so row-level security never sees their inserts.
-- Automations (depth > 1) and server jobs (no session) are left alone.
create or replace function public.projects_manager_only()
returns trigger language plpgsql security definer set search_path to 'public' as $$
begin
  if auth.uid() is not null and pg_trigger_depth() = 1 and not is_manager_plus() then
    raise exception 'Only managers and above can create projects. Ask your manager to create it.';
  end if;
  return new;
end $$;

drop trigger if exists projects_manager_only on public.projects;
create trigger projects_manager_only before insert on public.projects
  for each row execute function public.projects_manager_only();

create or replace function public.projects_delete_audit()
returns trigger language plpgsql security definer set search_path to 'public' as $$
begin
  if auth.uid() is not null then
    insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary)
    values (old.org_id, auth.uid(), 'project.deleted', 'project', old.id, 'Deleted project ' || old.name);
  end if;
  return old;
end $$;

drop trigger if exists projects_delete_audit on public.projects;
create trigger projects_delete_audit after delete on public.projects
  for each row execute function public.projects_delete_audit();

revoke execute on function public.projects_manager_only() from public, anon, authenticated;
revoke execute on function public.projects_delete_audit() from public, anon, authenticated;
