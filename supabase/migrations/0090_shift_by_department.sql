-- 0090 — A person's shift follows their department (GHL India Ventures, decided 2026-12-15).
--
--   * IT & Technology department → the "IT & Technology" shift, 10:00–18:00.
--   * Every other department (and nobody-in-a-department) → "General", 10:00–19:00.
--   Working days stay Monday–Saturday (0089).
--
-- 0089 created a "Standard" shift (10:00–18:30) for the people who had none. There is no separate
-- standard: those 12 move to General and Standard is deleted.
--
-- So that nobody is left on a default again, `profiles_shift_by_department` (BEFORE INSERT / UPDATE OF
-- department_id, shift_id) sets the shift from the department for a new person and when somebody moves
-- department. It only replaces a department shift (General or a shift tied to a department) or an empty
-- one — a person deliberately put on Night, Flexible or a Support shift keeps it. A department gets its
-- own shift by creating a shift with `department_id` set; otherwise its people get General. It runs after
-- `profiles_guard` (trigger order is alphabetical), so it sees the department that is actually saved.
--
-- Company working hours (Admin → Organization) are aligned to 10:00–19:00. Before-values are in
-- archive.shifts_20261215 / archive.profile_shift_20261215 / archive.org_settings_20261215 (0089).

create or replace function shift_for_department(p_org uuid, p_department uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select s.id from shifts s where s.org_id = p_org and s.active and p_department is not null and s.department_id = p_department order by s.created_at limit 1),
    (select s.id from shifts s where s.org_id = p_org and s.active and s.name = 'General' order by s.created_at limit 1))
$$;

create or replace function profiles_shift_by_department() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  cur shifts%rowtype;
  target uuid;
begin
  if tg_op = 'UPDATE' and new.department_id is not distinct from old.department_id and new.shift_id is not null then
    return new;  -- not a department move, and a shift is set: leave it alone
  end if;
  if new.shift_id is not null then
    select * into cur from shifts where id = new.shift_id;
    -- a deliberately chosen non-department shift (Night, Flexible, Support…) is kept
    if found and cur.department_id is null and cur.name <> 'General' then return new; end if;
    -- on an UPDATE that sets the shift explicitly without moving department, respect it
    if tg_op = 'UPDATE' and new.department_id is not distinct from old.department_id then return new; end if;
  end if;
  target := shift_for_department(new.org_id, new.department_id);
  if target is not null then new.shift_id := target; end if;
  return new;
exception when others then
  return new;  -- choosing a shift must never block saving a person
end $$;

revoke execute on function shift_for_department(uuid, uuid), profiles_shift_by_department() from public, anon, authenticated;

drop trigger if exists profiles_shift_by_department on profiles;
create trigger profiles_shift_by_department before insert or update of department_id, shift_id on profiles
  for each row execute function profiles_shift_by_department();

do $$
declare
  v_org uuid := (select id from organizations where tenant_code = 'GHL-001');
  v_std uuid := (select id from shifts where org_id = (select id from organizations where tenant_code = 'GHL-001') and name = 'Standard');
begin
  if v_org is null then raise exception 'GHL India Ventures not found'; end if;

  -- Everyone on Standard or without a shift gets their department's shift.
  update profiles p set shift_id = shift_for_department(p.org_id, p.department_id)
   where p.org_id = v_org and not coalesce(p.is_external, false)
     and (p.shift_id is null or p.shift_id = v_std);

  -- People on General who are in a department with its own shift (none today) move to it.
  update profiles p set shift_id = shift_for_department(p.org_id, p.department_id)
   where p.org_id = v_org and p.shift_id = (select id from shifts where org_id = v_org and name = 'General')
     and shift_for_department(p.org_id, p.department_id) is distinct from p.shift_id;

  if v_std is not null then
    if exists (select 1 from profiles where shift_id = v_std) then raise exception 'Standard shift still assigned'; end if;
    delete from shifts where id = v_std;
  end if;

  update organizations
     set settings = jsonb_set(jsonb_set(settings, '{working_hours,start}', '"10:00"'), '{working_hours,end}', '"19:00"')
   where id = v_org and settings ? 'working_hours';
end $$;
