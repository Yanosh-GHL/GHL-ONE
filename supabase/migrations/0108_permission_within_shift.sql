-- 0108 — Hourly permissions must sit inside the person's own shift (IT & Technology 10:00–18:00,
-- General 10:00–19:00). Time outside it used up allowance without moving when they were expected.
-- Only new requests are checked. A shift that ends the next morning is left unchecked.
create or replace function public.hourly_permission_shift_check() returns trigger
language plpgsql security definer set search_path = public as $$
declare st time; en time;
begin
  select coalesce(s.start_time, (o.settings->'working_hours'->>'start')::time, time '09:30'),
         coalesce(s.end_time,   (o.settings->'working_hours'->>'end')::time,   time '18:30')
    into st, en
    from profiles p
    join organizations o on o.id = p.org_id
    left join shifts s on s.id = p.shift_id
   where p.id = new.user_id;

  if st < en and (new.start_time < st or new.end_time > en) then
    raise exception 'Permission must be within your shift, % to %.',
      to_char(date '2000-01-01' + st, 'FMHH12:MI AM'), to_char(date '2000-01-01' + en, 'FMHH12:MI AM');
  end if;
  return new;
end $$;

revoke execute on function public.hourly_permission_shift_check() from public, anon, authenticated;

drop trigger if exists trg_hourly_permission_shift on public.hourly_permissions;
create trigger trg_hourly_permission_shift
  before insert on public.hourly_permissions
  for each row execute function public.hourly_permission_shift_check();
