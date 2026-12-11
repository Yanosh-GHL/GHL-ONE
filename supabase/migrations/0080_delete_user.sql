-- ============================================================================================
-- 0080 — Delete user: two options, and Deactivate signs the person out
-- ============================================================================================
--
-- Until now a person could only be deactivated. Administrators asked for a real delete with
-- two choices:
--
--   1. REMOVE PERSON, KEEP RECORDS  (`remove_user_keep_records`, permission `people.delete`)
--      The account can never sign in again; their attendance, leave, tasks, projects, messages
--      and HR history stay exactly where they are, attributed to them, so the company's records
--      remain complete. Nothing is deleted, so no foreign key fires.
--
--   2. ERASE PERSON AND THEIR DATA  (`erase_user`, new permission `people.erase`)
--      Deletes the account itself. `profiles.id` references `auth.users` ON DELETE CASCADE, so
--      the profile goes, and with it every personal row that cascades (~95 kinds); shared work
--      (~188 kinds — tasks, projects, messages, meetings) stays and loses the name.
--      **Only where it is legally permissible**: it REFUSES while the person has any record an
--      employer may be required to keep (attendance, leave, time entries, HR documents,
--      expense / payroll requests). For those people option 1 is the only route. That is the
--      "wherever legally and technically permissible" rule, without inventing retention periods.
--
-- Shared by both:
--   * `user_removal_check(user)` — the preview AND the refusal rules. The dialog renders it and
--     both actions re-run it, so what the admin was shown and what the database enforces cannot
--     disagree.
--   * Refused for: yourself; a platform owner; the company's last Super Admin; somebody outside
--     your company; somebody with active access to ANOTHER company (their login is shared by
--     every company they belong to — a platform owner must remove that access first); the head
--     of a department (name a new head first).
--   * Open work moves to the person the admin chooses before anything else happens; direct
--     reports move to the removed person's own manager, else to that same person.
--   * A typed reason (≥ 12 characters) goes to audit_logs; the company's other Super Admins are
--     told. The audit row records the name and email at the time (0044's rule: an audit record
--     outlives the person in it).
--
-- And separately: the plain Deactivate (Admin → People toggle, bulk deactivate) only flipped
-- `profiles.is_active`, leaving the person's session alive until their next page load. A
-- trigger now deletes their auth sessions on that flip, the same way freeze_user and
-- set_employee_status already did.
--
-- Erasing runs the account delete with the request's JWT claims cleared, for that statement
-- only. Reason: 0058 — a BEFORE UPDATE guard also intercepts the FK's ON DELETE SET NULL, and the
-- guards in this schema stand down when `auth.uid()` is null (as they do for any cascade or cron).
-- With the admin's claims still set, a guard such as department_guard or message_edit_guard would
-- try to "restore" a column on somebody else's row in the middle of the cascade. Every permission
-- and refusal check has already run by then, under the admin's real identity.
-- ============================================================================================

-- ---------------------------------------------------------------------- 1. the permission
insert into public.permissions (key, label, description, grp, risk, legacy_alias, module, action, position)
values ('people.erase', 'People · erase',
        'Permanently delete a person and their personal data. Refused while they have records the company must keep.',
        'people', 'high', null, 'people', 'erase', 204)
on conflict (key) do nothing;

-- `people.delete` already exists (0040: high risk, refines people.manage). Its description now
-- says what it does.
update public.permissions
   set description = 'Remove a person: they can no longer sign in, and their records are kept.'
 where key = 'people.delete';

-- ---------------------------------------------------------------------- 2. preview + rules
create or replace function public.user_removal_check(p_user uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  me        uuid := auth.uid();
  p         profiles%rowtype;
  v_org     uuid := current_org();
  can_rm    boolean := coalesce(has_perm('people.delete', me), false);
  can_er    boolean := coalesce(has_perm('people.erase', me), false);
  common    text[] := '{}';
  er_only   text[] := '{}';
  others    text[];
  heads     text[];
  remaining int;
  retained  jsonb;
  ret_total int;
  work      jsonb;
  work_total int;
  n_storage int := 0;
begin
  if me is null or not (can_rm or can_er) then
    raise exception 'You do not have permission to remove people.';
  end if;
  select * into p from profiles where id = p_user;
  if p.id is null or p.org_id is distinct from v_org then
    raise exception 'That person is not in this company.';
  end if;

  -- Refusals that apply to both options.
  if p.id = me then common := array_append(common, 'You cannot remove yourself.'); end if;
  if exists (select 1 from platform_admins where user_id = p.id) then
    common := array_append(common, 'This person is platform staff. Only a platform owner can change that, from the platform console.');
  end if;
  if p.is_active and (p.role = 'super_admin' or is_company_super_admin(p.id)) then
    select count(*) into remaining from profiles x
     where x.org_id = p.org_id and x.is_active and x.id <> p.id
       and (x.role = 'super_admin' or is_company_super_admin(x.id));
    if remaining = 0 then
      common := array_append(common, 'This is the company''s last active Super Admin. Make somebody else a Super Admin first.');
    end if;
  end if;
  select array_agg(o.name order by o.name) into others
    from memberships m join organizations o on o.id = m.org_id
   where m.user_id = p.id and m.org_id <> p.org_id and m.status = 'active';
  if others is not null then
    common := array_append(common, 'Also has access to ' || array_to_string(others, ', ') ||
      '. Their sign-in is shared by every company, so a platform owner must remove that access first (Platform → Registrations).');
  end if;
  select array_agg(d.name order by d.name) into heads from departments d where d.head_id = p.id;
  if heads is not null then
    common := array_append(common, 'Heads ' || array_to_string(heads, ', ') || '. Choose a new department head first.');
  end if;

  -- What would move to somebody else.
  work := jsonb_build_object(
    'tasks',     (select count(*) from tasks where assignee_id = p.id and status not in ('done','cancelled')),
    'projects',  (select count(*) from projects where owner_id = p.id and not archived and status not in ('completed','cancelled')),
    'approvals', (select count(*) from approvals where approver_id = p.id and status = 'pending'),
    'help',      (select count(*) from help_requests where owner_id = p.id and status in ('new','accepted','working','waiting')),
    'channels',  (select count(*) from channels where owner_id = p.id and not archived),
    'files',     (select count(*) from files where owner_id = p.id),
    'reports',   (select count(*) from profiles where manager_id = p.id and is_active)
  );
  select coalesce(sum(value::int), 0) into work_total from jsonb_each_text(work);

  -- Records an employer may have to keep. Their presence is what makes erasing impermissible.
  retained := jsonb_build_object(
    'attendance_days',   (select count(*) from attendance_days where user_id = p.id),
    'attendance_events', (select count(*) from attendance_events where user_id = p.id),
    'leaves',            (select count(*) from leaves where user_id = p.id),
    'time_entries',      (select count(*) from time_entries where user_id = p.id),
    'hr_documents',      (select count(*) from employee_documents where user_id = p.id),
    'requests',          (select count(*) from requests where user_id = p.id)
  );
  select coalesce(sum(value::int), 0) into ret_total from jsonb_each_text(retained);
  if ret_total > 0 then
    er_only := array_append(er_only,
      'Has ' || ret_total || ' attendance, leave, timesheet, HR-document or expense record(s) the company may be required to keep. Use “Remove person, keep records” instead.');
  end if;

  begin
    select count(*) into n_storage from storage.objects where owner = p.id;
  exception when others then n_storage := null;
  end;

  return jsonb_build_object(
    'person', jsonb_build_object('id', p.id, 'name', p.full_name, 'email', p.email, 'role', p.role,
                                 'designation', p.designation, 'is_active', p.is_active, 'status', p.status,
                                 'manager_id', p.manager_id),
    'work', work,
    'work_total', work_total,
    'retained', retained,
    'retained_total', ret_total,
    'storage_objects', n_storage,
    'can_remove', can_rm,
    'can_erase', can_er,
    'remove_blockers', to_jsonb(common || case when not can_rm then array['You do not hold the “People · remove” permission.'] else '{}'::text[] end),
    'erase_blockers',  to_jsonb(common || er_only || case when not can_er then array['You do not hold the “People · erase” permission.'] else '{}'::text[] end)
  );
end $$;

-- ---------------------------------------------------------------------- 3. shared steps
/* Moves open work, reports and access off the person. Internal: called only by the two actions
   below, after their checks. Not granted to anybody. */
create or replace function public._removal_handover(p_user uuid, p_to uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  p profiles%rowtype;
  n_tasks int; n_projects int; n_files int; n_approvals int; n_help int; n_channels int; n_reports int;
  n_grants int; n_chan_members int; n_proj_members int; n_roles int; n_overrides int;
begin
  select * into p from profiles where id = p_user;

  update tasks set assignee_id = p_to where assignee_id = p_user and status not in ('done','cancelled'); get diagnostics n_tasks = row_count;
  update projects set owner_id = p_to where owner_id = p_user and not archived and status not in ('completed','cancelled'); get diagnostics n_projects = row_count;
  update files set owner_id = p_to where owner_id = p_user; get diagnostics n_files = row_count;
  update approvals set approver_id = p_to, delegated_from = p_user where approver_id = p_user and status = 'pending'; get diagnostics n_approvals = row_count;
  update help_requests set owner_id = p_to where owner_id = p_user and status in ('new','accepted','working','waiting'); get diagnostics n_help = row_count;
  update channels set owner_id = p_to where owner_id = p_user and not archived; get diagnostics n_channels = row_count;
  update profiles set manager_id = coalesce(case when p.manager_id <> p_user then p.manager_id end, p_to)
   where manager_id = p_user and id <> p_user; get diagnostics n_reports = row_count;

  update access_grants set revoked_at = now(), revoked_by = auth.uid() where user_id = p_user and revoked_at is null; get diagnostics n_grants = row_count;
  delete from channel_members cm using channels ch
   where cm.channel_id = ch.id and cm.user_id = p_user and ch.type <> 'dm'; get diagnostics n_chan_members = row_count;
  delete from project_members where user_id = p_user; get diagnostics n_proj_members = row_count;
  delete from user_roles where user_id = p_user; get diagnostics n_roles = row_count;
  delete from permission_overrides where user_id = p_user; get diagnostics n_overrides = row_count;
  delete from push_subscriptions where user_id = p_user;
  delete from calendar_feed_tokens where user_id = p_user;
  delete from active_workspace where user_id = p_user;
  delete from ai_memory where user_id = p_user;
  update memberships set status = 'left' where user_id = p_user;

  if p_to is not null and (n_tasks + n_projects + n_files + n_approvals + n_help + n_channels + n_reports) > 0 then
    insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
    values (p_to, 'action_required', 'Work handed to you from ' || coalesce(nullif(p.full_name, ''), 'a removed person'),
            n_tasks || ' tasks, ' || n_projects || ' projects, ' || n_approvals || ' approvals, ' || n_help || ' help requests, '
              || n_reports || ' direct reports · ' || p_reason,
            '/my-work', 'profile', p_user, auth.uid());
  end if;

  return jsonb_build_object('tasks', n_tasks, 'projects', n_projects, 'files', n_files, 'approvals', n_approvals,
                            'help', n_help, 'channels', n_channels, 'reports', n_reports, 'grants', n_grants,
                            'channel_memberships', n_chan_members, 'project_memberships', n_proj_members,
                            'roles', n_roles, 'overrides', n_overrides);
end $$;

/* Validates the common arguments and returns the preview; raises on the first refusal. */
create or replace function public._removal_validate(p_user uuid, p_to uuid, p_reason text, p_kind text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare chk jsonb; blockers jsonb;
begin
  chk := user_removal_check(p_user);
  blockers := case when p_kind = 'erase' then chk->'erase_blockers' else chk->'remove_blockers' end;
  if jsonb_array_length(blockers) > 0 then
    raise exception '%', blockers->>0 using errcode = 'restrict_violation';
  end if;
  if length(btrim(coalesce(p_reason, ''))) < 12 then
    raise exception 'Give a reason of at least 12 characters. It is kept in the audit log.';
  end if;
  if (chk->>'work_total')::int > 0 then
    if p_to is null then
      raise exception 'This person still has open work or direct reports. Choose who takes it over.';
    end if;
    if p_to = p_user or not exists (select 1 from profiles where id = p_to and org_id = current_org() and is_active and not coalesce(frozen, false)) then
      raise exception 'The person taking over must be an active colleague in this company.';
    end if;
  end if;
  return chk;
end $$;

-- ---------------------------------------------------------------------- 4. option 1
create or replace function public.remove_user_keep_records(p_user uuid, p_transfer_to uuid default null, p_reason text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  me     uuid := auth.uid();
  chk    jsonb;
  p      profiles%rowtype;
  moved  jsonb;
  locked_email text := 'removed+' || p_user::text || '@invalid.ghl-one';
begin
  if not coalesce(has_perm('people.delete', me), false) then
    raise exception 'You do not have permission to remove people.';
  end if;
  chk := _removal_validate(p_user, p_transfer_to, p_reason, 'remove');
  select * into p from profiles where id = p_user;

  moved := _removal_handover(p_user, p_transfer_to, btrim(p_reason));

  -- The profile stays — it is what their attendance, leave and work history point at. Contact
  -- details and the photo go; the name, title and employee code stay so the records stay readable.
  perform set_config('ghl.account_approval', p_user::text, true);
  perform set_config('ghl.change_reason', 'Removed: ' || btrim(p_reason), true);
  update profiles
     set is_active = false, status = 'exited', presence = 'offline', phone = null, avatar_url = null,
         status_text = null, status_until = null, live_room_id = null, live_state = null,
         notice_ends_on = coalesce(notice_ends_on, current_date)
   where id = p_user;
  perform set_config('ghl.account_approval', '', true);

  -- The login can never be used again: signed out everywhere, address and password replaced,
  -- banned. The address is freed, so the same person could be invited back later as a new account.
  delete from auth.sessions where user_id = p_user;
  update auth.users
     set email = locked_email,
         encrypted_password = crypt(gen_random_uuid()::text, gen_salt('bf')),
         banned_until = now() + interval '100 years',
         raw_user_meta_data = jsonb_build_object('removed', true),
         updated_at = now()
   where id = p_user;
  begin
    update auth.identities
       set identity_data = coalesce(identity_data, '{}'::jsonb) || jsonb_build_object('email', locked_email)
     where user_id = p_user and provider = 'email';
  exception when others then null;
  end;

  insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary, new_value)
  values (p.org_id, me, 'people.removed', 'profile', p_user, p.full_name || ' <' || p.email || '>',
          jsonb_build_object('reason', btrim(p_reason), 'transfer_to', p_transfer_to, 'moved', moved,
                             'kept', chk->'retained'));

  insert into notifications (user_id, org_id, kind, title, body, link, entity_type, entity_id, actor_id)
  select x.id, p.org_id, 'security', p.full_name || ' was removed',
         person_name(me) || ' removed this account. Their records are kept. Reason: ' || btrim(p_reason),
         '/admin?tab=people', 'profile', p_user, me
    from profiles x
   where x.org_id = p.org_id and x.is_active and x.id <> me
     and (x.role = 'super_admin' or is_company_super_admin(x.id));

  return jsonb_build_object('ok', true, 'moved', moved, 'kept', chk->'retained');
end $$;

-- ---------------------------------------------------------------------- 5. option 2
create or replace function public.erase_user(p_user uuid, p_transfer_to uuid default null, p_reason text default null, p_confirm_name text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  me      uuid := auth.uid();
  chk     jsonb;
  p       profiles%rowtype;
  moved   jsonb;
  objects jsonb := '[]'::jsonb;
  saved_claims text;
  saved_sub    text;
begin
  if not coalesce(has_perm('people.erase', me), false) then
    raise exception 'You do not have permission to erase people.';
  end if;
  chk := _removal_validate(p_user, p_transfer_to, p_reason, 'erase');
  select * into p from profiles where id = p_user;
  if lower(btrim(coalesce(p_confirm_name, ''))) <> lower(btrim(p.full_name)) then
    raise exception 'Type the person''s full name exactly to confirm.';
  end if;

  moved := _removal_handover(p_user, p_transfer_to, btrim(p_reason));

  -- Their files in storage cannot be deleted from SQL (storage.protect_delete). Hand the list
  -- back so the browser can remove them through the Storage API under the admin's own session.
  begin
    select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket_id, 'name', name)), '[]'::jsonb)
      into objects from storage.objects where owner = p_user;
  exception when others then objects := '[]'::jsonb;
  end;

  -- Written first: the audit row is the only trace left, and must not depend on the account.
  insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary, new_value)
  values (p.org_id, me, 'people.erased', 'profile', p_user, p.full_name || ' <' || p.email || '>',
          jsonb_build_object('reason', btrim(p_reason), 'transfer_to', p_transfer_to, 'moved', moved,
                             'storage_objects', jsonb_array_length(objects)));

  insert into notifications (user_id, org_id, kind, title, body, link, entity_type, entity_id, actor_id)
  select x.id, p.org_id, 'security', p.full_name || ' was erased',
         person_name(me) || ' permanently deleted this account and its personal data. Reason: ' || btrim(p_reason),
         '/admin?tab=people', 'profile', null, me
    from profiles x
   where x.org_id = p.org_id and x.is_active and x.id not in (me, p_user)
     and (x.role = 'super_admin' or is_company_super_admin(x.id));

  -- The cascade runs as the system, like any other FK action (see header).
  saved_claims := current_setting('request.jwt.claims', true);
  saved_sub    := current_setting('request.jwt.claim.sub', true);
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.jwt.claim.sub', '', true);
  delete from auth.users where id = p_user;
  perform set_config('request.jwt.claims', coalesce(saved_claims, ''), true);
  perform set_config('request.jwt.claim.sub', coalesce(saved_sub, ''), true);

  if exists (select 1 from profiles where id = p_user) then
    raise exception 'The account could not be erased.';
  end if;

  return jsonb_build_object('ok', true, 'moved', moved, 'storage', objects);
end $$;

-- ---------------------------------------------------------------------- 6. Deactivate signs out
create or replace function public.profiles_end_sessions_on_deactivate()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  begin
    delete from auth.sessions where user_id = new.id;
  exception when others then
    raise notice 'could not end sessions for %: %', new.id, sqlerrm;
  end;
  return null;
end $$;

drop trigger if exists profiles_end_sessions_on_deactivate on public.profiles;
create trigger profiles_end_sessions_on_deactivate
  after update of is_active on public.profiles
  for each row
  when (old.is_active and not new.is_active)
  execute function public.profiles_end_sessions_on_deactivate();

-- ---------------------------------------------------------------------- 7. grants (0059 / 0068)
revoke all on function public.user_removal_check(uuid)                   from public, anon;
revoke all on function public.remove_user_keep_records(uuid, uuid, text)  from public, anon;
revoke all on function public.erase_user(uuid, uuid, text, text)          from public, anon;
revoke all on function public._removal_handover(uuid, uuid, text)         from public, anon, authenticated;
revoke all on function public._removal_validate(uuid, uuid, text, text)   from public, anon, authenticated;
revoke all on function public.profiles_end_sessions_on_deactivate()       from public, anon, authenticated;
grant execute on function public.user_removal_check(uuid)                  to authenticated;
grant execute on function public.remove_user_keep_records(uuid, uuid, text) to authenticated;
grant execute on function public.erase_user(uuid, uuid, text, text)         to authenticated;
