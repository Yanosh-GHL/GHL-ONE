-- 0097 — Edit company: departments from the platform side.
--
-- The company wizard gained an edit mode (/platform/<id>/edit). Every other part of a company can
-- already be changed from the platform pages, but departments could not: `dept_write` is scoped to
-- `current_org()`, so a platform owner could only add a department to a company by entering its
-- workspace. This function is the platform's way in, and it is deliberately narrow:
--
--   * add a department, or rename / recolour an existing one — never delete. Removing a department
--     that has people, a head, a channel and history is an administrative act inside the company.
--   * a rename keeps the slug: department links (/departments/<slug>) and its channel keep working.
--   * a new department gets its own department channel, exactly as create_company() makes them.
--   * the same gate as create_company(): platform owner or operations, and platform_can_touch(org).
--   * recorded in platform_audit_logs with what was added and what was renamed.
--
-- department_guard() reverts name / colour for anyone who is not an administrator *of the company
-- they are currently in*, which a platform owner editing another company is not — so the rename
-- would succeed and silently change nothing. The function names the company it is editing in a
-- transaction-local setting and the guard stands down for that company only (the idiom of
-- ghl.transfer_notified, 0056, and ghl.account_approval, 0060). A client cannot set it: set_config
-- is not reachable through the API.

create or replace function public.department_guard()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if auth.uid() is null then return new; end if;          -- FK actions, migrations, cron
  -- platform_save_company_departments() has already checked the caller for this company.
  if current_setting('ghl.platform_department_edit', true) = new.org_id::text then return new; end if;
  if not (is_admin() or has_admin_perm('department.manage')) then
    new.name := old.name; new.slug := old.slug; new.color := old.color; new.position := old.position; new.org_id := old.org_id;
    if new.head_id is not null or exists (select 1 from profiles where id = old.head_id) then
      new.head_id := old.head_id;
    end if;
  end if;
  return new;
end $function$;

create or replace function public.platform_save_company_departments(p_org uuid, p_departments jsonb, p_reason text default null)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  d jsonb; v_id uuid; v_name text; v_color text; v_old record; v_slug text; v_base text; v_pos int; v_new uuid;
  added jsonb := '[]'::jsonb; renamed jsonb := '[]'::jsonb;
begin
  if not coalesce(is_platform_admin() and platform_role() in ('platform_super_admin','platform_ops') and platform_can_touch(p_org), false) then
    raise exception 'Only platform administrators can change this company''s departments';
  end if;
  if not exists (select 1 from organizations where id = p_org) then raise exception 'That company no longer exists'; end if;
  if p_departments is null or jsonb_typeof(p_departments) <> 'array' then raise exception 'Departments must be a list'; end if;

  perform set_config('ghl.platform_department_edit', p_org::text, true);

  for d in select * from jsonb_array_elements(p_departments) loop
    v_name := btrim(coalesce(d->>'name', ''));
    v_color := case when coalesce(d->>'color', '') ~* '^#[0-9a-f]{6}$' then lower(d->>'color') end;
    if v_name = '' then continue; end if;
    if length(v_name) > 80 then raise exception 'Department name "%" is longer than 80 characters', left(v_name, 40); end if;

    if nullif(d->>'id', '') is not null then
      v_id := (d->>'id')::uuid;
      select id, name, color into v_old from departments where id = v_id and org_id = p_org;
      if not found then raise exception 'A department in the list does not belong to this company'; end if;
      if v_old.name is distinct from v_name or (v_color is not null and v_old.color is distinct from v_color) then
        update departments set name = v_name, color = coalesce(v_color, color) where id = v_id;
        renamed := renamed || jsonb_build_object('id', v_id, 'from', v_old.name, 'to', v_name);
      end if;
    else
      if exists (select 1 from departments where org_id = p_org and lower(btrim(name)) = lower(v_name)) then continue; end if;
      v_base := coalesce(nullif(trim(both '-' from regexp_replace(lower(v_name), '[^a-z0-9]+', '-', 'g')), ''), 'department');
      v_slug := v_base;
      while exists (select 1 from departments where org_id = p_org and slug = v_slug)
         or exists (select 1 from channels where org_id = p_org and slug = v_slug) loop
        v_slug := v_base || '-' || substr(md5(random()::text), 1, 4);
      end loop;
      select coalesce(max(position) + 1, 0) into v_pos from departments where org_id = p_org;
      insert into departments (org_id, name, slug, color, icon, position)
      values (p_org, v_name, v_slug, coalesce(v_color, '#64748b'), 'building', v_pos)
      returning id into v_new;
      insert into channels (org_id, type, name, slug, description, department_id, visibility)
      values (p_org, 'department', v_slug, v_slug, v_name || ' department channel', v_new, 'department_open');
      added := added || jsonb_build_object('id', v_new, 'name', v_name);
    end if;
  end loop;

  perform set_config('ghl.platform_department_edit', '', true);

  if jsonb_array_length(added) > 0 or jsonb_array_length(renamed) > 0 then
    insert into platform_audit_logs (actor_id, actor_email, org_id, action, entity_type, entity_id, reason, summary, details)
    values (auth.uid(), (select email from profiles where id = auth.uid()), p_org, 'platform.departments_saved', 'organization', p_org,
            nullif(btrim(coalesce(p_reason, '')), ''),
            concat_ws(' · ',
              case when jsonb_array_length(added) > 0 then jsonb_array_length(added) || ' added' end,
              case when jsonb_array_length(renamed) > 0 then jsonb_array_length(renamed) || ' renamed' end),
            jsonb_build_object('added', added, 'renamed', renamed));
  end if;

  return jsonb_build_object('added', added, 'renamed', renamed);
end $function$;

-- Supabase grants EXECUTE on new public functions to anon explicitly (0068): revoke from both.
revoke all on function public.platform_save_company_departments(uuid, jsonb, text) from public, anon;
grant execute on function public.platform_save_company_departments(uuid, jsonb, text) to authenticated;
