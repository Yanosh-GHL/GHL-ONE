-- 0095 — Administrator Mode visits, and every company switch in the company's own audit trail.
--
-- Approved 2026-12-15: Administrator Mode stays for platform staff only; a reason opens an 8-hour
-- visit; the company's Super Admins are told once per visit; everything recorded.
--
-- Before
--  * set_active_workspace asked platform staff for a reason on EVERY entry (enforced only in the
--    screen — the database accepted an empty one), and wrote it to platform_audit_logs, which the
--    company's own administrators cannot read. The prompt said "recorded in the company's own audit
--    trail"; it was not.
--  * A member switching companies, or a person switching accounts, left no audit record at all.
--  * Actions taken inside a company in administrative mode were recorded under the person's name
--    with nothing showing they were done as platform staff.
--
-- Now
--  * admin_visits: one row per administrative visit (who, which company, reason, start, end).
--    Entering a company as platform staff needs a reason of at least 12 characters unless the
--    person already has an open visit to that company (8 hours). Re-entering within it continues
--    the visit: logged, no new prompt, no new notification.
--  * Every entry — member or administrative — writes the company's own audit_logs. Administrative
--    entries still go to platform_audit_logs too.
--  * Opening a visit notifies the company's Super Admins once.
--  * audit_logs.admin_mode / admin_visit_id are stamped by a BEFORE INSERT trigger whenever the
--    actor is platform staff acting in a company they are not a member of. Set at write time by
--    the database, so no screen can forget it. audit_logs stays append-only.
--  * leave_admin_mode(): closes the visit and returns the person to their own company.
--  * log_account_switch(): an account switch on this browser (Switch account) is recorded in the
--    company the person lands in.
--  * my_workspaces carries visit_ends_at, so the selector knows when no reason is needed.
--
-- Nothing is granted: who may enter which company is exactly what it was (membership or
-- platform_can_touch), and every read is still RLS-scoped to current_org().

-------------------------------------------------------------------------------- visits
create table if not exists public.admin_visits (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organizations(id) on delete cascade,
  user_id     uuid not null,                 -- no FK: the record outlives the account (0044)
  actor_label text,
  reason      text not null,
  started_at  timestamptz not null default now(),
  ends_at     timestamptz not null default now() + interval '8 hours',
  ended_at    timestamptz,
  entries     int not null default 1
);
create index if not exists admin_visits_open_idx on public.admin_visits (user_id, org_id, ends_at desc);
create index if not exists admin_visits_org_idx on public.admin_visits (org_id, started_at desc);

alter table public.admin_visits enable row level security;
-- Read: the person themselves, the company's managers and above (same audience as audit_read),
-- and platform owners. No write policy: only the functions below write.
drop policy if exists admin_visits_read on public.admin_visits;
create policy admin_visits_read on public.admin_visits for select to authenticated
  using (user_id = auth.uid() or (org_id = current_org() and is_manager_plus()) or is_platform_owner());

-- The open visit (if any) a person has to a company.
create or replace function public.open_admin_visit(p_org uuid, p_user uuid default auth.uid())
 returns uuid
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select v.id from admin_visits v
   where v.user_id = p_user and v.org_id = p_org and v.ended_at is null and v.ends_at > now()
   order by v.started_at desc limit 1
$function$;

-------------------------------------------------------------------------------- audit tagging
alter table public.audit_logs
  add column if not exists admin_mode boolean not null default false,
  add column if not exists admin_visit_id uuid;

create or replace function public.audit_admin_mode_tag()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare u uuid := auth.uid();
begin
  if u is null or new.org_id is null then return new; end if;
  if exists (select 1 from profiles p where p.id = u and p.org_id = new.org_id) then return new; end if;
  if exists (select 1 from memberships m where m.user_id = u and m.org_id = new.org_id and m.status = 'active') then return new; end if;
  if platform_can_touch(new.org_id, u) then
    new.admin_mode := true;
    new.admin_visit_id := open_admin_visit(new.org_id, u);
  end if;
  return new;
exception when others then
  return new;   -- tagging must never stop the audit row itself
end $function$;

drop trigger if exists trg_audit_admin_mode on public.audit_logs;
create trigger trg_audit_admin_mode before insert on public.audit_logs
  for each row execute function public.audit_admin_mode_tag();

-------------------------------------------------------------------------------- entering a company
create or replace function public.set_active_workspace(p_org uuid, p_reason text default null::text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  o organizations%rowtype; is_member boolean; is_staff boolean; is_home boolean;
  v_visit uuid; v_ends timestamptz; v_new_visit boolean := false; v_name text; v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  select * into o from organizations where id = p_org;
  if o.id is null then raise exception 'workspace not found'; end if;
  select exists (select 1 from memberships m where m.user_id = auth.uid() and m.org_id = p_org and m.status = 'active') into is_member;
  select exists (select 1 from profiles p where p.id = auth.uid() and p.org_id = p_org) into is_home;
  is_member := is_member or is_home;
  is_staff := platform_can_touch(p_org);
  if not (is_member or is_staff) then
    insert into security_events (org_id, kind, user_id, details)
    values (p_org, 'cross_tenant_attempt', auth.uid(), jsonb_build_object('target_org', p_org, 'severity', 'high'));
    raise exception 'You do not have access to this workspace';
  end if;
  if is_member and o.status in ('suspended','archived','closed') then raise exception 'This workspace is % and cannot be opened', o.status; end if;
  select full_name into v_name from profiles where id = auth.uid();

  -- Administrative entry: a reason opens an 8-hour visit; re-entering within it continues it.
  if is_staff and not is_member then
    v_visit := open_admin_visit(p_org);
    if v_visit is null then
      if v_reason is null or length(v_reason) < 12 then
        raise exception 'Say why you are entering % (at least 12 characters). It is recorded in the company''s own audit trail and its Super Admins are told.', o.name;
      end if;
      insert into admin_visits (org_id, user_id, actor_label, reason) values (p_org, auth.uid(), v_name, v_reason) returning id, ends_at into v_visit, v_ends;
      v_new_visit := true;
    else
      update admin_visits set entries = entries + 1 where id = v_visit returning ends_at, reason into v_ends, v_reason;
    end if;
  end if;

  insert into active_workspace (user_id, org_id) values (auth.uid(), p_org)
    on conflict (user_id) do update set org_id = excluded.org_id, switched_at = now();
  update memberships set last_used_at = now() where user_id = auth.uid() and org_id = p_org;

  -- The company's own audit trail, for every entry.
  insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary, new_value)
  values (p_org, auth.uid(),
          case when is_staff and not is_member then 'workspace.admin_entered' else 'workspace.entered' end,
          'organization', p_org,
          case when is_staff and not is_member
               then coalesce(v_name, 'Platform staff') || ' entered in administrative mode' || case when v_new_visit then '' else ' (continuing visit)' end || ': ' || v_reason
               else coalesce(v_name, 'Someone') || ' switched to ' || o.name end,
          jsonb_build_object('visit_id', v_visit, 'new_visit', v_new_visit));

  if is_staff and not is_member then
    insert into platform_audit_logs (actor_id, actor_email, org_id, action, entity_type, entity_id, reason, summary)
    values (auth.uid(), (select email from profiles where id = auth.uid()), p_org, 'platform.workspace_entered', 'organization', p_org, v_reason, o.name);
    if v_new_visit then
      insert into notifications (user_id, org_id, kind, priority, title, body, link, entity_type, entity_id, actor_id)
      select x.id, p_org, 'security', 'important',
             coalesce(v_name, 'Platform staff') || ' entered ' || o.name || ' in administrative mode',
             'Reason: ' || v_reason || '. Their access is open until ' || to_char(v_ends at time zone 'Asia/Kolkata', 'HH24:MI DD Mon') || ' IST, and everything they do is marked in the audit log.',
             '/admin?tab=audit', 'organization', p_org, auth.uid()
        from profiles x
       where x.org_id = p_org and x.is_active and x.id <> auth.uid()
         and (x.role = 'super_admin' or is_company_super_admin(x.id));
    end if;
  end if;

  return jsonb_build_object('ok', true, 'org_id', p_org, 'name', o.name, 'mode', case when is_member then 'member' else 'platform_admin' end,
                            'status', o.status, 'visit_id', v_visit, 'visit_ends_at', v_ends, 'new_visit', v_new_visit);
end $function$;

-------------------------------------------------------------------------------- leaving
create or replace function public.leave_admin_mode()
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v_org uuid; v_home uuid; v_name text;
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  select org_id into v_org from active_workspace where user_id = auth.uid();
  select org_id, full_name into v_home, v_name from profiles where id = auth.uid();
  if v_org is not null and v_org is distinct from v_home then
    update admin_visits set ended_at = now() where user_id = auth.uid() and org_id = v_org and ended_at is null and ends_at > now();
    if found then
      insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary)
      values (v_org, auth.uid(), 'workspace.admin_left', 'organization', v_org, coalesce(v_name, 'Platform staff') || ' left administrative mode');
    end if;
  end if;
  delete from active_workspace where user_id = auth.uid();
  return jsonb_build_object('ok', true, 'org_id', v_home);
end $function$;

-------------------------------------------------------------------------------- account switch
create or replace function public.log_account_switch(p_from text default null)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v_name text; v_email text;
begin
  if auth.uid() is null then return; end if;
  select full_name, email into v_name, v_email from profiles where id = auth.uid();
  insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary, new_value)
  values (current_org(), auth.uid(), 'account.switched_in', 'profile', auth.uid(),
          coalesce(v_name, v_email, 'Someone') || ' switched to this account on their browser',
          jsonb_build_object('from', left(coalesce(p_from, ''), 200)));
end $function$;

-------------------------------------------------------------------------------- selector data
create or replace function public.my_workspaces()
 returns jsonb
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select coalesce(jsonb_agg(x order by x->>'name'), '[]'::jsonb) from (
    select jsonb_build_object('org_id', o.id, 'name', o.name, 'slug', o.slug, 'tenant_code', o.tenant_code, 'logo_url', o.logo_url,
                              'accent_color', o.accent_color, 'status', o.status, 'role', m.role, 'mode', 'member',
                              'active', (select a.org_id from active_workspace a where a.user_id = auth.uid()) = o.id,
                              'visit_ends_at', null) as x
      from memberships m join organizations o on o.id = m.org_id
     where m.user_id = auth.uid() and m.status = 'active'
    union all
    select jsonb_build_object('org_id', o.id, 'name', o.name, 'slug', o.slug, 'tenant_code', o.tenant_code, 'logo_url', o.logo_url,
                              'accent_color', o.accent_color, 'status', o.status, 'role', null, 'mode', 'platform_admin',
                              'active', (select a.org_id from active_workspace a where a.user_id = auth.uid()) = o.id,
                              'visit_ends_at', (select v.ends_at from admin_visits v where v.id = open_admin_visit(o.id))) as x
      from organizations o
     where is_platform_admin() and platform_can_touch(o.id)
       and not exists (select 1 from memberships m where m.user_id = auth.uid() and m.org_id = o.id and m.status = 'active')
  ) s
$function$;

-------------------------------------------------------------------------------- grants
revoke all on function public.open_admin_visit(uuid, uuid) from public, anon, authenticated;
revoke all on function public.audit_admin_mode_tag() from public, anon, authenticated;
revoke all on function public.leave_admin_mode() from public, anon;
revoke all on function public.log_account_switch(text) from public, anon;
grant execute on function public.leave_admin_mode() to authenticated;
grant execute on function public.log_account_switch(text) to authenticated;
revoke all on table public.admin_visits from anon;
grant select on table public.admin_visits to authenticated;
