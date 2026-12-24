-- 0099 — every company gets the standard leave types.
--
-- 0009 seeded leave_types for the first company only (a literal org id). A company created afterwards
-- through create_company() had none, so Apply for leave showed an empty "Leave type" dropdown and a
-- person could not request leave at all (and 0098's half-day request had no type to attach to).
--
-- This (1) gives every company that has no leave types the same seven, with the same quotas, and
-- (2) seeds them for each new company from now on. A company that already has any leave type is left
-- exactly as it is — nothing it configured is added to, renamed or overwritten.

create or replace function seed_default_leave_types(p_org uuid) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if exists (select 1 from leave_types where org_id = p_org) then return 0; end if;
  insert into leave_types (org_id, code, name, annual_quota, paid, requires_hr, color, position) values
    (p_org, 'CL',  'Casual leave',         12, true,  false, '#2563eb', 0),
    (p_org, 'SL',  'Sick leave',           10, true,  false, '#e11d48', 1),
    (p_org, 'EL',  'Earned leave',         15, true,  true,  '#059669', 2),
    (p_org, 'CO',  'Comp-off',              0, true,  false, '#f59e0b', 3),
    (p_org, 'ML',  'Maternity / parental',  0, true,  true,  '#9333ea', 4),
    (p_org, 'LWP', 'Unpaid leave',          0, false, true,  '#64748b', 5),
    (p_org, 'WFH', 'Work from home',        0, true,  false, '#0891b2', 6)
  on conflict (org_id, code) do nothing;
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function seed_default_leave_types(uuid) from public, anon, authenticated;

create or replace function organizations_seed_leave_types() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform seed_default_leave_types(new.id);
  return null;
end $$;
revoke execute on function organizations_seed_leave_types() from public, anon, authenticated;

drop trigger if exists organizations_seed_leave_types on organizations;
create trigger organizations_seed_leave_types after insert on organizations
  for each row execute function organizations_seed_leave_types();

-- Backfill: every existing company with none.
do $$
declare o record; total int := 0;
begin
  for o in select id from organizations loop
    total := total + seed_default_leave_types(o.id);
  end loop;
  raise notice 'leave types added: %', total;
end $$;
