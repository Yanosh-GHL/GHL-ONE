-- HR monitors leave; it does not decide it. The manager's decision is final.
-- (HR is still told when a manager approves — see 0100 leaves_inform_hr.)

create or replace function leave_before_change() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.manager_id := coalesce(new.manager_id, (select manager_id from profiles where id = new.user_id));
    new.days := coalesce(new.days, leave_days(new.starts_on, new.ends_on, new.half_day));
    return new;
  end if;
  -- Decisions belong to someone other than the requester, and never to the HR step.
  if new.manager_decision is distinct from old.manager_decision and auth.uid() is not null and auth.uid() = new.user_id then
    raise exception 'You cannot decide your own leave request';
  end if;
  new.hr_decision := old.hr_decision;
  if new.manager_decision is distinct from old.manager_decision then
    if new.manager_decision = 'approved' then
      new.status := 'approved';
    elsif new.manager_decision in ('rejected','changes_requested') then
      new.status := new.manager_decision;
    end if;
    if new.manager_decision is not null then
      new.decided_by := auth.uid(); new.decided_at := now();
    end if;
  end if;
  return new;
end $$;

-- Only the manager (assigned, or management in the hierarchy) may update a request; HR and leave.approve holders no longer can.
drop policy if exists leaves_mgr on leaves;
create policy leaves_mgr on leaves for update to authenticated
  using (org_id = current_org() and (is_manager_plus() or user_id = auth.uid() or manager_id = auth.uid()));

update leave_types set requires_hr = false where requires_hr;

-- Anything left waiting on the retired HR step is already approved by its manager.
update leaves set status = 'approved', decided_by = coalesce(decided_by, manager_id), decided_at = coalesce(decided_at, now())
 where status = 'pending' and manager_decision = 'approved';
