-- 0082 — Invite or appoint a company's administrator from the platform (Platform → company → Admins).
--
-- Why: an existing company had no way to get an administrator. The only route was the optional admin
-- e-mail in the New-company wizard (create_company). A company created without one — GHL INDIA ASSETS —
-- showed "No administrator — invite a super admin" with nothing to invite them with. The in-company
-- route (Enter workspace → Admin → Invites) filed the invite under the owner's HOME company, offered no
-- Super Admin level, and is gated on the owner's own rank.
--
-- What:
--   invites.company_admin          marks an invite that makes the person the company's administrator.
--   invites.org_id default         current_org(), so an in-company invite lands in the company being
--                                  worked in, not the inviter's home company (InvitesAdmin bug).
--   platform_invite_company_admin  owner-only: a Super Admin invite into a named company.
--   platform_cancel_company_admin_invite
--   platform_company_admin_invites  owner-only read of a company's pending admin invites (an owner
--                                  cannot read another company's invites under invites_rw).
--   platform_make_company_admin    owner-only: an existing member of THAT company becomes its admin.
--   grant_company_admin_invite     AFTER INSERT on profiles: a sign-up that redeems a company-admin
--                                  invite also receives that company's `company_super_admin` role, so
--                                  the admin arrives with level AND authority (the 0073 pattern).
--
-- Deliberately NOT done: making somebody from another company the admin through a membership. Inside a
-- company a person's level is read from their HOME profile (current_role_level) and security roles count
-- only in the home company (0050), so a cross-company "admin" would have authority by accident and none
-- by design. A company administrator gets their own account in that company — one login per company,
-- the same model as bennet@jaminbazaar.in.

alter table public.invites add column if not exists company_admin boolean not null default false;
alter table public.invites alter column org_id set default current_org();

comment on column public.invites.company_admin is
  'This invite makes the person the company''s administrator: Super Admin level plus the company_super_admin role at sign-up (grant_company_admin_invite).';

-- ---------------------------------------------------------------------------------------------------
create or replace function public.platform_invite_company_admin(
  p_org uuid, p_email text, p_name text default null, p_phone text default null,
  p_department uuid default null, p_reason text default null)
returns jsonb
language plpgsql security definer set search_path to 'public'
as $$
declare v_email text := lower(btrim(coalesce(p_email, ''))); v_org organizations%rowtype; v_inv uuid; v_existing record;
begin
  if not is_platform_owner() then
    raise exception 'Only a platform owner can appoint a company administrator.' using errcode = 'insufficient_privilege';
  end if;
  select * into v_org from organizations where id = p_org;
  if v_org.id is null then raise exception 'No such company.'; end if;
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Enter a valid e-mail address.'; end if;
  if length(btrim(coalesce(p_reason, ''))) < 8 then raise exception 'Give a reason (at least 8 characters).'; end if;
  if p_department is not null and not exists (select 1 from departments where id = p_department and org_id = p_org) then
    raise exception 'That department is not in %.', v_org.name;
  end if;

  select p.id, p.org_id, o.name as org_name into v_existing
    from profiles p join organizations o on o.id = p.org_id where lower(p.email) = v_email limit 1;
  if v_existing.id is not null then
    if v_existing.org_id = p_org then
      raise exception '% already has an account in %. Use "Make admin" instead.', v_email, v_org.name;
    end if;
    raise exception '% already has an account in %. A company administrator needs their own account in % — invite a different e-mail address.', v_email, v_existing.org_name, v_org.name;
  end if;

  insert into invites (org_id, email, full_name, role, department_id, designation, invited_by, phone, company_admin)
  values (p_org, v_email, nullif(btrim(coalesce(p_name, '')), ''), 'super_admin', p_department, 'Company Administrator', auth.uid(),
          nullif(btrim(coalesce(p_phone, '')), ''), true)
  on conflict (org_id, email) do update
    set role = 'super_admin', company_admin = true, designation = 'Company Administrator',
        full_name = coalesce(excluded.full_name, invites.full_name), phone = coalesce(excluded.phone, invites.phone),
        department_id = coalesce(excluded.department_id, invites.department_id), invited_by = excluded.invited_by
  returning id into v_inv;

  insert into platform_audit_logs (actor_id, org_id, action, entity_type, entity_id, reason, summary, details)
  values (auth.uid(), p_org, 'platform.company_admin_invited', 'invite', v_inv, p_reason, v_email,
          jsonb_build_object('name', p_name, 'department', p_department));
  return jsonb_build_object('ok', true, 'invite_id', v_inv);
end $$;

-- ---------------------------------------------------------------------------------------------------
create or replace function public.platform_cancel_company_admin_invite(p_invite uuid, p_reason text default null)
returns jsonb
language plpgsql security definer set search_path to 'public'
as $$
declare v invites%rowtype;
begin
  if not is_platform_owner() then
    raise exception 'Only a platform owner can cancel a company administrator invite.' using errcode = 'insufficient_privilege';
  end if;
  select * into v from invites where id = p_invite;
  if v.id is null then raise exception 'No such invite.'; end if;
  if v.accepted_at is not null then raise exception 'That invite has already been used — the account exists.'; end if;
  if not (v.company_admin or v.role = 'super_admin') then raise exception 'That is not an administrator invite.'; end if;
  if length(btrim(coalesce(p_reason, ''))) < 8 then raise exception 'Give a reason (at least 8 characters).'; end if;

  delete from invites where id = p_invite;
  insert into platform_audit_logs (actor_id, org_id, action, entity_type, entity_id, reason, summary, details)
  values (auth.uid(), v.org_id, 'platform.company_admin_invite_cancelled', 'invite', v.id, p_reason, v.email, '{}'::jsonb);
  return jsonb_build_object('ok', true);
end $$;

-- ---------------------------------------------------------------------------------------------------
create or replace function public.platform_company_admin_invites(p_org uuid)
returns jsonb
language sql stable security definer set search_path to 'public'
as $$
  select case when not coalesce(is_platform_owner(), false) then '[]'::jsonb else
    coalesce((select jsonb_agg(jsonb_build_object(
        'id', i.id, 'email', i.email, 'name', i.full_name, 'phone', i.phone, 'department_id', i.department_id,
        'created_at', i.created_at, 'invited_by', (select full_name from profiles where id = i.invited_by),
        'company_admin', i.company_admin) order by i.created_at desc)
      from invites i
     where i.org_id = p_org and i.accepted_at is null and (i.company_admin or i.role = 'super_admin')), '[]'::jsonb)
  end
$$;

-- ---------------------------------------------------------------------------------------------------
create or replace function public.platform_make_company_admin(p_org uuid, p_email text, p_reason text default null)
returns jsonb
language plpgsql security definer set search_path to 'public'
as $$
declare p profiles%rowtype; v_org text; v_role uuid; v_home text;
begin
  if not is_platform_owner() then
    raise exception 'Only a platform owner can appoint a company administrator.' using errcode = 'insufficient_privilege';
  end if;
  select name into v_org from organizations where id = p_org;
  if v_org is null then raise exception 'No such company.'; end if;
  if length(btrim(coalesce(p_reason, ''))) < 8 then raise exception 'Give a reason (at least 8 characters).'; end if;

  select * into p from profiles where lower(email) = lower(btrim(coalesce(p_email, ''))) limit 1;
  if p.id is null then raise exception 'Nobody has an account with that e-mail. Use "Invite admin" instead.'; end if;
  if p.org_id is distinct from p_org then
    select name into v_home from organizations where id = p.org_id;
    raise exception '% belongs to %. A company administrator needs their own account in % — invite a different e-mail address.', p.email, v_home, v_org;
  end if;
  if not p.is_active then raise exception '% is not active. Approve or reactivate the account first.', p.email; end if;

  select id into v_role from system_roles where org_id = p_org and key = 'company_super_admin';
  if v_role is null then raise exception '% has no Company Super Admin role to grant.', v_org; end if;

  -- profile_guard reverts a level change by anybody below Super Admin/Director in their own company;
  -- name this person so it stands down for this row only (the 0060 approve_account idiom).
  perform set_config('ghl.account_approval', p.id::text, true);
  update profiles set role = 'super_admin' where id = p.id and role is distinct from 'super_admin';
  perform set_config('ghl.account_approval', '', true);

  insert into user_roles (user_id, system_role_id, org_id, reason)
  values (p.id, v_role, p_org, 'Appointed company administrator from the platform: ' || btrim(p_reason))
  on conflict (user_id, system_role_id) do nothing;

  insert into platform_audit_logs (actor_id, org_id, action, entity_type, entity_id, reason, summary, details)
  values (auth.uid(), p_org, 'platform.company_admin_appointed', 'profile', p.id, p_reason, p.email,
          jsonb_build_object('previous_level', p.role));
  return jsonb_build_object('ok', true, 'user_id', p.id);
end $$;

-- ---------------------------------------------------------------------------------------------------
-- At sign-up: redeeming a company-admin invite also grants that company's company_super_admin role.
-- The wizard's invite (create_company) is matched too — it is written as super_admin + designation
-- 'Company Administrator' and pre-dates the company_admin column. Runs with no session (GoTrue), so
-- guard_user_role stands down; a failure never fails the sign-up.
create or replace function public.grant_company_admin_invite()
returns trigger
language plpgsql security definer set search_path to 'public'
as $$
begin
  begin
    if exists (select 1 from invites i
                where i.org_id = new.org_id and lower(i.email) = lower(new.email) and i.role = 'super_admin'
                  and (i.company_admin or i.designation = 'Company Administrator')) then
      insert into user_roles (user_id, system_role_id, org_id, reason)
      select new.id, sr.id, new.org_id, 'Company administrator invite — granted when the account was created'
        from system_roles sr
       where sr.key = 'company_super_admin' and sr.org_id = new.org_id
      on conflict (user_id, system_role_id) do nothing;
    end if;
  exception when others then
    return new;
  end;
  return new;
end $$;

drop trigger if exists profiles_grant_company_admin_invite on public.profiles;
create trigger profiles_grant_company_admin_invite
  after insert on public.profiles for each row execute function public.grant_company_admin_invite();

-- Privileges (0059/0068): new functions arrive granted to anon and authenticated in this project.
revoke all on function public.platform_invite_company_admin(uuid, text, text, text, uuid, text) from public, anon;
revoke all on function public.platform_cancel_company_admin_invite(uuid, text) from public, anon;
revoke all on function public.platform_company_admin_invites(uuid) from public, anon;
revoke all on function public.platform_make_company_admin(uuid, text, text) from public, anon;
grant execute on function public.platform_invite_company_admin(uuid, text, text, text, uuid, text) to authenticated;
grant execute on function public.platform_cancel_company_admin_invite(uuid, text) to authenticated;
grant execute on function public.platform_company_admin_invites(uuid) to authenticated;
grant execute on function public.platform_make_company_admin(uuid, text, text) to authenticated;
revoke all on function public.grant_company_admin_invite() from public, anon, authenticated;
