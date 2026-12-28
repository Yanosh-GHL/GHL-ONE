-- 0106 — Hourly permissions: what was submitted and decided cannot be rewritten.
-- 0105 validated status changes only, so through the API a requester could file a request already
-- marked approved, name any colleague as the deciding manager, or move an approved one to other hours.
-- Fires before trg_hourly_permission_before (triggers run in name order). Stands down with no session,
-- so system work and FK "set null" cascades still run (0058).

create or replace function public.hourly_permission_lock() returns trigger
language plpgsql set search_path = public as $$
begin
  if auth.uid() is null then return new; end if;

  if tg_op = 'INSERT' then
    new.status := 'pending';
    new.manager_id := null;          -- trg_hourly_permission_before fills it from the profile
    new.decided_by := null;
    new.decided_at := null;
    new.decision_note := null;
    new.created_at := now();
    return new;
  end if;

  if (new.org_id, new.user_id, new.manager_id, new.day, new.start_time, new.end_time,
      new.duration_minutes, new.reason, new.created_at)
     is distinct from
     (old.org_id, old.user_id, old.manager_id, old.day, old.start_time, old.end_time,
      old.duration_minutes, old.reason, old.created_at) then
    raise exception 'A submitted permission request cannot be edited. Withdraw it and send a new one.';
  end if;

  if new.status is distinct from old.status then
    if old.status <> 'pending' then
      raise exception 'This permission request has already been closed.';
    end if;
    if new.status not in ('approved', 'rejected') then
      new.decision_note := old.decision_note;
      new.decided_by := old.decided_by;
      new.decided_at := old.decided_at;
    end if;
  elsif (new.decision_note, new.decided_by, new.decided_at)
        is distinct from (old.decision_note, old.decided_by, old.decided_at) then
    raise exception 'A decision on a permission request cannot be edited.';
  end if;

  return new;
end $$;

revoke execute on function public.hourly_permission_lock() from public, anon, authenticated;

drop trigger if exists trg_hourly_permission_a_lock on public.hourly_permissions;
create trigger trg_hourly_permission_a_lock
  before insert or update on public.hourly_permissions
  for each row execute function public.hourly_permission_lock();
