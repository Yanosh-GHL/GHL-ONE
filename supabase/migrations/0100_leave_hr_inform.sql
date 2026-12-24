-- 0100 — HR is told about every leave once the manager has approved it.
--
-- Before: HR heard about a leave only when its type needed HR's own approval (Earned, Maternity/parental,
-- Unpaid — "HR approval needed", sent by leave_before_change). Casual, Sick, Comp-off and Work from home
-- went from the manager straight to "approved" and HR never knew, so HR's picture of who is away
-- (balances, cover, payroll) depended on somebody remembering to tell them.
--
-- Now, when a manager's approval is the final step (the request becomes approved at that moment), the
-- people who hold hr.manage in that company get an information notice. A leave that needs HR's approval
-- is not announced twice: those already send "HR approval needed" at the same moment, and HR's own
-- decision is theirs, so they are not told about it again.
-- Not notified: the employee, and the manager who approved. Nothing about the approval flow changes.

create or replace function leave_inform_hr() returns trigger
language plpgsql security definer set search_path = public as $$
declare lt_name text; who uuid; emp text;
begin
  if new.status = 'approved' and new.manager_decision = 'approved' and old.manager_decision is distinct from 'approved' then
    select name into lt_name from leave_types where id = new.leave_type_id;
    emp := person_name(new.user_id);
    for who in
      select p.id from profiles p
       where p.org_id = new.org_id and p.is_active
         and p.id <> new.user_id and p.id is distinct from auth.uid()
         and has_perm('hr.manage', p.id)
    loop
      insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
      values (who, 'information', 'Leave approved: ' || emp,
              coalesce(lt_name, 'Leave') || ' · ' || to_char(new.starts_on, 'DD Mon') || case when new.ends_on <> new.starts_on then ' – ' || to_char(new.ends_on, 'DD Mon') else '' end
                || case when new.half_day then ' · half day' else '' end || ' · ' || coalesce(new.days::text, '') || ' day(s)'
                || ' · approved by their manager',
              '/calendar?tab=leave', 'leave', new.id, auth.uid());
    end loop;
  end if;
  return null;
end $$;
revoke execute on function leave_inform_hr() from public, anon, authenticated;

drop trigger if exists leaves_inform_hr on leaves;
create trigger leaves_inform_hr after update on leaves
  for each row when (old.manager_decision is distinct from new.manager_decision)
  execute function leave_inform_hr();
