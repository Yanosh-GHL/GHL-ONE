-- 0094 — Departments can be added, edited and deleted from Company → Departments, safely.
--
-- 1. A new department belongs to the company the person is working in.
--    The department editor sent `org_id = profile.org_id` — the person's HOME company. A Super Admin
--    working inside another company (workspace switch) filed the department under the wrong one.
--    The column now defaults to current_org() (as invites did in 0082) and the editor stops sending
--    it; dept_write still refuses any row outside current_org().
--
-- 2. Deleting a department can no longer destroy work.
--    Twelve tables reference departments ON DELETE CASCADE, among them channels (and so every
--    message in them), teams, help requests and help-desk services. A plain delete took all of
--    that with it, behind a "Delete permanently? Yes" with no warning. A BEFORE DELETE guard now
--    refuses while the department still has, and names:
--      active people · channels with messages · teams · help-desk services · help requests ·
--      open tasks · active projects
--    An empty department (or one whose only channels are unused) deletes as before. Its
--    configuration-only rows (coverage rules, break policies, office hours, automations…) are
--    meaningless without it and go with it.
--    System cascades (no session — e.g. a company being removed by the platform) are not blocked,
--    the convention every guard here follows since 0058.

alter table public.departments alter column org_id set default current_org();

create or replace function public.department_delete_guard()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  n_people int; n_channels int; n_teams int; n_services int; n_help int; n_tasks int; n_projects int;
  parts text[] := '{}';
begin
  if auth.uid() is null then return old; end if;
  select count(*) into n_people from profiles where department_id = old.id and is_active;
  select count(*) into n_channels from channels c where c.department_id = old.id and exists (select 1 from messages m where m.channel_id = c.id);
  select count(*) into n_teams from teams where department_id = old.id;
  select count(*) into n_services from service_catalog where department_id = old.id;
  select count(*) into n_help from help_requests where department_id = old.id or requester_department_id = old.id;
  select count(*) into n_tasks from tasks where department_id = old.id and status not in ('done','cancelled');
  select count(*) into n_projects from projects where department_id = old.id and not archived and status not in ('completed','cancelled');
  if n_people   > 0 then parts := array_append(parts, n_people   || case when n_people = 1 then ' person' else ' people' end); end if;
  if n_channels > 0 then parts := array_append(parts, n_channels || case when n_channels = 1 then ' channel with messages' else ' channels with messages' end); end if;
  if n_teams    > 0 then parts := array_append(parts, n_teams    || case when n_teams = 1 then ' team' else ' teams' end); end if;
  if n_services > 0 then parts := array_append(parts, n_services || case when n_services = 1 then ' help-desk service' else ' help-desk services' end); end if;
  if n_help     > 0 then parts := array_append(parts, n_help     || case when n_help = 1 then ' help request' else ' help requests' end); end if;
  if n_tasks    > 0 then parts := array_append(parts, n_tasks    || case when n_tasks = 1 then ' open task' else ' open tasks' end); end if;
  if n_projects > 0 then parts := array_append(parts, n_projects || case when n_projects = 1 then ' active project' else ' active projects' end); end if;
  if array_length(parts, 1) > 0 then
    raise exception '% cannot be deleted while it still has %. Move them to another department first — deleting would also delete its chats and requests.',
      old.name, array_to_string(parts, ', ') using errcode = 'restrict_violation';
  end if;
  insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary)
  values (old.org_id, auth.uid(), 'department.deleted', 'department', old.id, old.name);
  return old;
end $function$;

drop trigger if exists departments_delete_guard on public.departments;
create trigger departments_delete_guard before delete on public.departments
  for each row execute function public.department_delete_guard();

revoke all on function public.department_delete_guard() from public, anon, authenticated;
