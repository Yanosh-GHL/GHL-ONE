-- ============================================================================================
-- 0081 — Erase: a Super Admin may erase records that would otherwise have to be kept
-- ============================================================================================
--
-- 0080's Erase refused outright while a person had attendance, leave, timesheet, HR-document or
-- expense records, because an employer may be required to keep them. That is right as a default
-- but wrong when the company knows better (a test account, or HR/legal confirming the records are
-- not needed), and the only way round it was SQL.
--
-- Now:
--   * For a Super Admin (`profiles.role = 'super_admin'` or the `company_super_admin` role) the
--     retention rule is no longer a blocker. `user_removal_check` reports it as
--     `retention_warning` instead, and `erase_user` refuses unless `p_override_retention` is true —
--     the dialog's "I confirm these records do not need to be kept" checkbox.
--   * For everybody else nothing changes: it stays in `erase_blockers`.
--   * The audit row records `retention_overridden` and exactly which records were deleted, and the
--     other Super Admins' notice says so.
--
-- `erase_user` and `_removal_validate` gain a parameter, which would make a second overload, so
-- the 0080 signatures are dropped first.
-- ============================================================================================

drop function if exists public.erase_user(uuid, uuid, text, text);
drop function if exists public._removal_validate(uuid, uuid, text, text);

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
  -- Only a Super Admin may erase records an employer may have to keep, and only by saying so.
  can_ovr   boolean := coalesce(is_company_super_admin(me), false)
                       or exists (select 1 from profiles where id = me and role = 'super_admin' and is_active);
  retention_msg text;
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
    retention_msg := 'Has ' || ret_total || ' attendance, leave, timesheet, HR-document or expense record(s) the company may be required to keep.';
    if not can_ovr then
      er_only := array_append(er_only, retention_msg || ' Use “Remove person, keep records” instead, or ask a Super Admin.');
    end if;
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
    -- Set when erasing would delete records that may have to be kept and the caller may override
    -- that (erase_user's p_override_retention). For anybody else it is already in erase_blockers.
    'retention_warning', case when ret_total > 0 and can_ovr then retention_msg end,
    'can_override_retention', can_ovr,
    'remove_blockers', to_jsonb(common || case when not can_rm then array['You do not hold the “People · remove” permission.'] else '{}'::text[] end),
    'erase_blockers',  to_jsonb(common || er_only || case when not can_er then array['You do not hold the “People · erase” permission.'] else '{}'::text[] end)
  );
end $$;

/* Validates the common arguments and returns the preview; raises on the first refusal. */
create or replace function public._removal_validate(p_user uuid, p_to uuid, p_reason text, p_kind text, p_override_retention boolean default false)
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
  if p_kind = 'erase' and chk->>'retention_warning' is not null and not coalesce(p_override_retention, false) then
    raise exception '% Confirm that they do not need to be kept to erase anyway.', chk->>'retention_warning'
      using errcode = 'restrict_violation';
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

create or replace function public.erase_user(p_user uuid, p_transfer_to uuid default null, p_reason text default null, p_confirm_name text default null, p_override_retention boolean default false)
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
  chk := _removal_validate(p_user, p_transfer_to, p_reason, 'erase', p_override_retention);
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
                             'storage_objects', jsonb_array_length(objects),
                             'retention_overridden', chk->>'retention_warning' is not null,
                             'records_deleted', case when chk->>'retention_warning' is not null then chk->'retained' end));

  insert into notifications (user_id, org_id, kind, title, body, link, entity_type, entity_id, actor_id)
  select x.id, p.org_id, 'security', p.full_name || ' was erased',
         person_name(me) || ' permanently deleted this account and its personal data'
           || case when chk->>'retention_warning' is not null
                   then ', including ' || (chk->>'retained_total') || ' attendance/leave/HR record(s) they confirmed need not be kept'
                   else '' end
           || '. Reason: ' || btrim(p_reason),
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

revoke all on function public.user_removal_check(uuid)                                from public, anon;
revoke all on function public.erase_user(uuid, uuid, text, text, boolean)              from public, anon;
revoke all on function public._removal_validate(uuid, uuid, text, text, boolean)      from public, anon, authenticated;
grant execute on function public.user_removal_check(uuid)                              to authenticated;
grant execute on function public.erase_user(uuid, uuid, text, text, boolean)           to authenticated;
