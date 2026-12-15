-- 0091 — The same working week and shift timings in every company (decided 2026-12-15).
--
--   * Working days: Monday–Saturday.
--   * Every department: "General" shift, 10:00–19:00.
--   * A department named "IT & Technology": its own shift, 10:00–18:00.
--   * Company working hours (organizations.settings.working_hours): 10:00–19:00, Mon–Sat, Asia/Kolkata.
--     This matters for more than display: attendance_recompute() decides "late" from the COMPANY start
--     time (+ grace), falling back to 09:30 when it is not set — which is what Jamin Bazaar had.
--
-- 0089/0090 did this for GHL India Ventures; this applies it to every company, and makes it hold for
-- companies created later:
--   * ensure_company_shifts(org) creates the missing General / IT & Technology shifts (never edits one
--     that exists — an administrator may have changed it on purpose).
--   * organizations: a new company gets the working hours and a General shift on creation.
--   * departments: creating (or renaming into) "IT & Technology" creates its shift and moves that
--     department's people on General onto it.
--   * profiles_shift_by_department (0090) now ensures the shifts exist before choosing one.
--
-- No attendance_days / attendance_events row is written. Days are re-judged against the new shifts by
-- the reports (same as 0089 option B); a stored day's late flag changes only if that day is recomputed.
-- Before-values: archive.shifts_20261215b, archive.profile_shift_20261215b, archive.org_settings_20261215b.

create or replace function ensure_company_shifts(p_org uuid) returns void
language plpgsql security definer set search_path = public as $$
declare d record;
begin
  if p_org is null then return; end if;
  if not exists (select 1 from shifts where org_id = p_org and name = 'General') then
    insert into shifts (org_id, name, kind, start_time, end_time, days, color)
    values (p_org, 'General', 'fixed', '10:00', '19:00', '{1,2,3,4,5,6}', '#2563eb');
  end if;
  for d in select id from departments where org_id = p_org and lower(btrim(name)) = 'it & technology' loop
    if not exists (select 1 from shifts where org_id = p_org and department_id = d.id) then
      insert into shifts (org_id, name, kind, start_time, end_time, days, color, department_id)
      values (p_org, 'IT & Technology', 'fixed', '10:00', '18:00', '{1,2,3,4,5,6}', '#0ea5e9', d.id);
    end if;
  end loop;
end $$;

create or replace function default_working_hours() returns jsonb
language sql immutable as $$
  select '{"start":"10:00","end":"19:00","days":["Mon","Tue","Wed","Thu","Fri","Sat"],"timezone":"Asia/Kolkata"}'::jsonb
$$;

-- 0090's trigger, now making sure the shifts exist first (a company created before this had none).
create or replace function profiles_shift_by_department() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  cur shifts%rowtype;
  target uuid;
begin
  if tg_op = 'UPDATE' and new.department_id is not distinct from old.department_id and new.shift_id is not null then
    return new;
  end if;
  if new.shift_id is not null then
    select * into cur from shifts where id = new.shift_id;
    if found and cur.department_id is null and cur.name <> 'General' then return new; end if;
    if tg_op = 'UPDATE' and new.department_id is not distinct from old.department_id then return new; end if;
  end if;
  perform ensure_company_shifts(new.org_id);
  target := shift_for_department(new.org_id, new.department_id);
  if target is not null then new.shift_id := target; end if;
  return new;
exception when others then
  return new;  -- choosing a shift must never block saving a person
end $$;

-- A new company starts with the working hours and a General shift.
create or replace function organizations_default_working_hours() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.settings is null or not (new.settings ? 'working_hours') then
    new.settings := coalesce(new.settings, '{}'::jsonb) || jsonb_build_object('working_hours', default_working_hours());
  end if;
  return new;
end $$;

create or replace function organizations_seed_shifts() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform ensure_company_shifts(new.id);
  return null;
exception when others then
  return null;  -- never fail creating a company over a shift
end $$;

drop trigger if exists organizations_default_working_hours on organizations;
create trigger organizations_default_working_hours before insert on organizations
  for each row execute function organizations_default_working_hours();
drop trigger if exists organizations_seed_shifts on organizations;
create trigger organizations_seed_shifts after insert on organizations
  for each row execute function organizations_seed_shifts();

-- An "IT & Technology" department gets its shift, and its people on General move onto it.
create or replace function departments_it_shift() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_shift uuid; v_general uuid;
begin
  if lower(btrim(new.name)) <> 'it & technology' then return null; end if;
  perform ensure_company_shifts(new.org_id);
  select id into v_shift from shifts where org_id = new.org_id and department_id = new.id order by created_at limit 1;
  select id into v_general from shifts where org_id = new.org_id and name = 'General' order by created_at limit 1;
  if v_shift is not null then
    update profiles set shift_id = v_shift
     where department_id = new.id and (shift_id is null or shift_id = v_general);
  end if;
  return null;
exception when others then
  return null;
end $$;

drop trigger if exists departments_it_shift on departments;
create trigger departments_it_shift after insert or update of name on departments
  for each row execute function departments_it_shift();

revoke execute on function ensure_company_shifts(uuid), profiles_shift_by_department(), organizations_default_working_hours(),
  organizations_seed_shifts(), departments_it_shift() from public, anon, authenticated;

alter table organizations alter column work_week set default '{1,2,3,4,5,6}';

-- ------------------------------------------------------------------ apply to every company
create schema if not exists archive;
create table if not exists archive.shifts_20261215b as select * from shifts;
create table if not exists archive.profile_shift_20261215b as select id as user_id, org_id, shift_id from profiles;
create table if not exists archive.org_settings_20261215b as select id, settings from organizations;

do $$
declare o record;
begin
  for o in select id from organizations loop
    perform ensure_company_shifts(o.id);
  end loop;

  -- The two standard shifts carry the standard timings everywhere.
  update shifts set start_time = '10:00', end_time = '19:00', days = '{1,2,3,4,5,6}'
   where name = 'General' and department_id is null
     and (start_time, end_time, days) is distinct from (time '10:00', time '19:00', '{1,2,3,4,5,6}'::int[]);
  update shifts s set start_time = '10:00', end_time = '18:00', days = '{1,2,3,4,5,6}'
    from departments d
   where d.id = s.department_id and lower(btrim(d.name)) = 'it & technology'
     and (s.start_time, s.end_time, s.days) is distinct from (time '10:00', time '18:00', '{1,2,3,4,5,6}'::int[]);

  -- Everyone without a shift, or on a department shift, gets their department's shift.
  update profiles p set shift_id = shift_for_department(p.org_id, p.department_id)
    from organizations org
   where org.id = p.org_id and not coalesce(p.is_external, false)
     and (p.shift_id is null
          or p.shift_id in (select id from shifts s where s.org_id = p.org_id and (s.name = 'General' or s.department_id is not null)))
     and shift_for_department(p.org_id, p.department_id) is distinct from p.shift_id;

  -- organizations.work_week (0022) is read by nothing today; kept in step so the record does not contradict itself.
  update organizations set work_week = '{1,2,3,4,5,6}' where work_week is distinct from '{1,2,3,4,5,6}';

  -- Company working hours.
  update organizations
     set settings = coalesce(settings, '{}'::jsonb) || jsonb_build_object('working_hours',
           coalesce(settings->'working_hours', '{}'::jsonb) || jsonb_build_object('start', '10:00', 'end', '19:00', 'days', '["Mon","Tue","Wed","Thu","Fri","Sat"]'::jsonb)
           || jsonb_build_object('timezone', coalesce(settings->'working_hours'->>'timezone', 'Asia/Kolkata')))
   where settings->'working_hours' is distinct from (coalesce(settings->'working_hours', '{}'::jsonb) || jsonb_build_object('start', '10:00', 'end', '19:00', 'days', '["Mon","Tue","Wed","Thu","Fri","Sat"]'::jsonb)
           || jsonb_build_object('timezone', coalesce(settings->'working_hours'->>'timezone', 'Asia/Kolkata')));
end $$;
