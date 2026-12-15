-- 0089 — Saturday is a full working day at GHL India Ventures (decided 2026-12-15).
--
-- The configuration said Monday–Friday while people clocked in every Saturday (≈ 9 a Saturday against
-- ≈ 10 a weekday over 60 days). Working days decide whether a missing day is an absence, whether late /
-- early leave / short day are flagged, whether the not-in nudges fire, and whether "Can't come in today"
-- (0088) is accepted.
--
-- Data only — no function changes. GHL India Ventures only (Jamin Bazaar is unchanged).
--   * General and IT & Technology shifts: days → Mon–Sat; hours unchanged.
--   * New shift "Standard" Mon–Sat 10:00–18:30 for the active people who had no shift. Those are the
--     hours the attendance functions already assumed for someone without a shift (org start 10:00,
--     default end 18:30), so only Saturday changes for them.
--   * organizations.settings.working_hours.days gains "Sat" (what Admin → Organization shows).
--
-- Past Saturdays are judged against the new days as well (option B, chosen 2026-12-15): Exceptions
-- will list a past Saturday with no clock-in and no approved leave as absent. No stored attendance
-- row is changed.
--
-- Before-values are kept in archive.shifts_20261215 and archive.profile_shift_20261215.

do $$
declare
  v_org uuid := (select id from organizations where tenant_code = 'GHL-001');
  v_std uuid;
begin
  if v_org is null then raise exception 'GHL India Ventures not found'; end if;

  create schema if not exists archive;
  create table if not exists archive.shifts_20261215 as select * from shifts where org_id = v_org;
  create table if not exists archive.profile_shift_20261215 as
    select id as user_id, shift_id from profiles where org_id = v_org;
  create table if not exists archive.org_settings_20261215 as
    select id, settings from organizations where id = v_org;

  update shifts set days = '{1,2,3,4,5,6}'
   where org_id = v_org and name in ('General', 'IT & Technology') and days <> '{1,2,3,4,5,6}';

  select id into v_std from shifts where org_id = v_org and name = 'Standard';
  if v_std is null then
    insert into shifts (org_id, name, kind, start_time, end_time, days, color)
    values (v_org, 'Standard', 'fixed', '10:00', '18:30', '{1,2,3,4,5,6}', '#475569')
    returning id into v_std;
  end if;

  update profiles set shift_id = v_std
   where org_id = v_org and is_active and not coalesce(is_external, false) and shift_id is null;

  update organizations
     set settings = jsonb_set(coalesce(settings, '{}'), '{working_hours,days}', '["Mon","Tue","Wed","Thu","Fri","Sat"]')
   where id = v_org and settings ? 'working_hours';
end $$;
