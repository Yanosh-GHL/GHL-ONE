-- 0112 — Fixes from the 29 December audit: self-approval, cross-company access, HR actions.
-- Function bodies are the live definitions with only the marked checks added.
alter table public.profiles add column if not exists exit_on date;

CREATE OR REPLACE FUNCTION public.correct_attendance(p_user uuid, p_day date, p_status text, p_note text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare o uuid;
begin
  if not (is_manager_plus() or has_admin_perm('attendance.manage')) then raise exception 'forbidden'; end if;
  select org_id into o from profiles where id = p_user;
  if o is null or o is distinct from current_org() then raise exception 'That person is not in this company.'; end if;
  if p_user = auth.uid() then raise exception 'Ask another manager or HR to correct your own attendance.'; end if;
  insert into attendance_days (org_id, user_id, day, status, corrected_by, correction_note)
  values (o, p_user, p_day, p_status, auth.uid(), p_note)
  on conflict (user_id, day) do update set status = excluded.status, corrected_by = excluded.corrected_by, correction_note = excluded.correction_note, missing_checkout = false;
  insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary, new_value)
  values (o, auth.uid(), 'attendance.corrected', 'profile', p_user, p_day::text || ' → ' || p_status, jsonb_build_object('note', p_note));
end $function$;

CREATE OR REPLACE FUNCTION public.transfer_work(p_from uuid, p_to uuid, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare n_tasks int; n_projects int; n_files int; n_approvals int; n_requests int;
begin
  if not coalesce(is_admin() or has_admin_perm('hr.manage') or has_admin_perm('people.manage') or has_admin_perm('security.manage') or is_manager_of(p_from), false) then raise exception 'forbidden'; end if;
  if (select count(*) from profiles where id in (p_from, p_to) and org_id = current_org()) <> 2 then
    raise exception 'Choose two different people in this company.';
  end if;
  update tasks set assignee_id = p_to where assignee_id = p_from and status not in ('done','cancelled'); get diagnostics n_tasks = row_count;
  update projects set owner_id = p_to where owner_id = p_from and not archived and status not in ('completed','cancelled'); get diagnostics n_projects = row_count;
  update files set owner_id = p_to where owner_id = p_from; get diagnostics n_files = row_count;
  update approvals set approver_id = p_to, delegated_from = p_from where approver_id = p_from and status = 'pending'; get diagnostics n_approvals = row_count;
  update help_requests set owner_id = p_to where owner_id = p_from and status in ('new','accepted','working','waiting'); get diagnostics n_requests = row_count;
  update channels set owner_id = p_to where owner_id = p_from and not archived;
  insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
  values (p_to, 'action_required', 'Work transferred to you from ' || person_name(p_from), n_tasks || ' tasks, ' || n_projects || ' projects, ' || n_approvals || ' approvals, ' || n_requests || ' requests' || coalesce(' · ' || p_reason, ''), '/my-work', 'profile', p_from, auth.uid());
  insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary, new_value)
  values (current_org(), auth.uid(), 'people.work_transferred', 'profile', p_from, person_name(p_from) || ' → ' || person_name(p_to), jsonb_build_object('tasks', n_tasks, 'projects', n_projects, 'files', n_files, 'approvals', n_approvals, 'requests', n_requests, 'reason', p_reason));
  return jsonb_build_object('tasks', n_tasks, 'projects', n_projects, 'files', n_files, 'approvals', n_approvals, 'requests', n_requests);
end $function$;

CREATE OR REPLACE FUNCTION public.leave_impact(p_user uuid, p_from date, p_to date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if not coalesce(p_user = auth.uid() or (
       exists (select 1 from profiles x where x.id = p_user and x.org_id = current_org())
       and (is_manager_plus() or is_manager_of(p_user) or is_hr() or has_admin_perm('leave.approve')
            or exists (select 1 from leaves l where l.user_id = p_user and l.manager_id = auth.uid()))), false)
  then raise exception 'forbidden'; end if;
  return (
select jsonb_build_object(
    'tasks', (select coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'title', t.title, 'due_date', t.due_date, 'priority', t.priority, 'project', (select name from projects where id = t.project_id))), '[]')
                from tasks t where t.assignee_id = p_user and t.status not in ('done','cancelled') and t.due_date is not null and (t.due_date at time zone 'Asia/Kolkata')::date between p_from and p_to + 1),
    'critical', (select count(*) from tasks t where t.assignee_id = p_user and t.status not in ('done','cancelled') and t.priority in ('critical','urgent') and t.due_date is not null and (t.due_date at time zone 'Asia/Kolkata')::date between p_from and p_to + 1),
    'waiting_on_user', (select count(*) from tasks t where t.waiting_on_user_id = p_user and t.status not in ('done','cancelled')),
    'meetings', (select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'title', m.title, 'starts_at', m.starts_at)), '[]') from meetings m join meeting_participants mp on mp.meeting_id = m.id where mp.user_id = p_user and (m.starts_at at time zone 'Asia/Kolkata')::date between p_from and p_to),
    'approvals', (select count(*) from approvals a where a.approver_id = p_user and a.status = 'pending'),
    'team_on_leave', (select coalesce(jsonb_agg(jsonb_build_object('name', p.full_name, 'from', l.starts_on, 'to', l.ends_on)), '[]') from leaves l join profiles p on p.id = l.user_id
                        where l.status = 'approved' and l.user_id <> p_user and p.department_id = (select department_id from profiles where id = p_user) and l.starts_on <= p_to and l.ends_on >= p_from)
  )
  );
end
$function$;

CREATE OR REPLACE FUNCTION public.prepare_handover(p_leave uuid, p_backup uuid, p_notes text DEFAULT NULL::text, p_task_ids uuid[] DEFAULT NULL::uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare l leaves%rowtype; items jsonb := '[]'::jsonb; t record;
begin
  select * into l from leaves where id = p_leave;
  if l.id is null then raise exception 'leave not found'; end if;
  if not (l.user_id = auth.uid() or is_manager_plus() or has_admin_perm('leave.approve')) then raise exception 'forbidden'; end if;
  if l.org_id is distinct from current_org() or not exists (select 1 from profiles x where x.id = p_backup and x.org_id = current_org()) then raise exception 'forbidden'; end if;
  for t in select id, title, assignee_id from tasks where assignee_id = l.user_id and status not in ('done','cancelled')
             and (p_task_ids is null or id = any(p_task_ids))
             and (p_task_ids is not null or (due_date is not null and (due_date at time zone 'Asia/Kolkata')::date between l.starts_on and l.ends_on + 1)) loop
    update tasks set assignee_id = p_backup, waiting_note = coalesce(waiting_note,'') || case when waiting_note is null then '' else ' · ' end || 'Covering for ' || person_name(l.user_id) || ' (leave)' where id = t.id;
    items := items || jsonb_build_object('task_id', t.id, 'title', t.title, 'from', t.assignee_id, 'to', p_backup);
  end loop;
  update leaves set handover = jsonb_build_object('backup_user_id', p_backup, 'notes', p_notes, 'items', items, 'prepared_at', now()) where id = p_leave;
  insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
  values (p_backup, 'action_required', 'You are the backup for ' || person_name(l.user_id) || ' (' || to_char(l.starts_on,'DD Mon') || ' – ' || to_char(l.ends_on,'DD Mon') || ')', coalesce(p_notes,'') || ' · ' || jsonb_array_length(items) || ' task(s) handed over', '/my-work', 'leave', l.id, auth.uid());
  return jsonb_build_object('items', items);
end $function$;

CREATE OR REPLACE FUNCTION public.my_leave_balances(p_user uuid DEFAULT NULL::uuid)
 RETURNS TABLE(leave_type_id uuid, code text, name text, color text, allocated numeric, used numeric, pending numeric, remaining numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare u uuid := coalesce(p_user, auth.uid()); y int := extract(year from now() at time zone 'Asia/Kolkata');
begin
  if u <> auth.uid() and not (is_lead_plus() or has_admin_perm('leave.approve') or has_admin_perm('hr.manage')) then raise exception 'forbidden'; end if;
  if u <> auth.uid() and not exists (select 1 from profiles x where x.id = u and x.org_id = current_org()) then raise exception 'forbidden'; end if;
  return query
  select lt.id, lt.code, lt.name, lt.color,
         coalesce(lb.allocated, lt.annual_quota),
         coalesce((select sum(coalesce(l.days, leave_days(l.starts_on, l.ends_on, l.half_day))) from leaves l where l.user_id = u and l.leave_type_id = lt.id and l.status = 'approved' and extract(year from l.starts_on) = y), 0),
         coalesce((select sum(coalesce(l.days, leave_days(l.starts_on, l.ends_on, l.half_day))) from leaves l where l.user_id = u and l.leave_type_id = lt.id and l.status = 'pending' and extract(year from l.starts_on) = y), 0),
         case when lt.annual_quota = 0 then null else coalesce(lb.allocated, lt.annual_quota) - coalesce((select sum(coalesce(l.days, leave_days(l.starts_on, l.ends_on, l.half_day))) from leaves l where l.user_id = u and l.leave_type_id = lt.id and l.status = 'approved' and extract(year from l.starts_on) = y), 0) end
    from leave_types lt
    left join leave_balances lb on lb.leave_type_id = lt.id and lb.user_id = u and lb.year = y
   where lt.org_id = (select org_id from profiles where id = u) and lt.active
   order by lt.position;
end $function$;

CREATE OR REPLACE FUNCTION public.offboard_user(p_user uuid, p_transfer_to uuid, p_reason text, p_last_day date DEFAULT CURRENT_DATE)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare moved jsonb; revoked jsonb; run uuid; mgr uuid;
begin
  if not (is_primary_admin() or has_admin_perm('hr.manage') or has_admin_perm('security.manage')) then raise exception 'forbidden'; end if;
  if not exists (select 1 from profiles where id = p_user and org_id = current_org()) then raise exception 'That person is not in this company.'; end if;
  if p_user = auth.uid() then raise exception 'You cannot offboard yourself.'; end if;
  select manager_id into mgr from profiles where id = p_user;
  moved := transfer_work(p_user, coalesce(p_transfer_to, mgr, auth.uid()), 'Offboarding');
  run := start_workflow('offboarding', p_user, jsonb_build_object('reason', p_reason, 'last_day', p_last_day, 'transfer_to', coalesce(p_transfer_to, mgr)));
  update profiles set manager_id = coalesce(p_transfer_to, mgr, auth.uid()) where manager_id = p_user and id <> coalesce(p_transfer_to, mgr, auth.uid());
  update leaves set manager_id = coalesce(p_transfer_to, mgr, auth.uid()) where manager_id = p_user and status = 'pending' and user_id <> coalesce(p_transfer_to, mgr, auth.uid());
  if p_last_day <= (now() at time zone 'Asia/Kolkata')::date then
    perform set_config('ghl.offboarding', p_user::text, true);
    perform set_config('ghl.account_approval', p_user::text, true);
    revoked := revoke_everywhere(p_user, 'Offboarding: ' || coalesce(p_reason, ''));
    perform set_config('ghl.account_approval', '', true);
  else
    update profiles set exit_on = p_last_day where id = p_user;
  end if;
  insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary, new_value)
  values (current_org(), auth.uid(), 'people.offboarded', 'profile', p_user, person_name(p_user), jsonb_build_object('reason', p_reason, 'last_day', p_last_day, 'moved', moved, 'revoked', revoked));
  return jsonb_build_object('run_id', run, 'moved', moved, 'revoked', revoked);
end $function$;

CREATE OR REPLACE FUNCTION public.revoke_everywhere(p_user uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare o uuid; g int; c int; pm int;
begin
  if not coalesce(is_primary_admin() or has_admin_perm('security.manage') or current_setting('ghl.offboarding', true) = p_user::text, false) then raise exception 'forbidden'; end if;
  select org_id into o from profiles where id = p_user;
  update access_grants set revoked_at = now(), revoked_by = auth.uid() where user_id = p_user and revoked_at is null; get diagnostics g = row_count;
  delete from channel_members cm using channels ch where cm.channel_id = ch.id and cm.user_id = p_user and ch.visibility <> 'company_open' and ch.type <> 'dm'; get diagnostics c = row_count;
  delete from project_members where user_id = p_user; get diagnostics pm = row_count;
  update profiles set is_active = false, presence = 'offline' where id = p_user;
  insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary, new_value)
  values (o, auth.uid(), 'security.revoke_everywhere', 'profile', p_user, person_name(p_user), jsonb_build_object('reason', p_reason, 'grants', g, 'channels', c, 'projects', pm));
  return jsonb_build_object('grants', g, 'channels', c, 'projects', pm);
end $function$;

CREATE OR REPLACE FUNCTION public.apply_role_change(p_change uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare c role_changes%rowtype;
begin
  select * into c from role_changes where id = p_change;
  if c.id is null or c.org_id is distinct from current_org() then raise exception 'not found'; end if;
  if not (is_admin() or has_admin_perm('hr.manage')) then raise exception 'forbidden'; end if;
  if c.new_role = 'super_admin' and not is_primary_admin() then raise exception 'only the primary admin can grant super_admin'; end if;
  update profiles set role = c.new_role, designation = coalesce(c.new_designation, designation), manager_id = coalesce(c.new_manager_id, manager_id) where id = c.user_id;
  if (select role from profiles where id = c.user_id) is distinct from c.new_role then
    raise exception 'Only a director or Super Admin can change a person''s level.';
  end if;
  update role_changes set status = 'applied', applied_at = now(), applied_by = auth.uid() where id = p_change;
  insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary, old_value, new_value)
  values (c.org_id, auth.uid(), 'people.role_changed', 'profile', c.user_id, person_name(c.user_id) || ': ' || coalesce(c.old_role::text,'?') || ' → ' || c.new_role::text, jsonb_build_object('role', c.old_role, 'designation', c.old_designation), jsonb_build_object('role', c.new_role, 'designation', c.new_designation));
  insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
  values (c.user_id, 'information', 'Your role is now ' || coalesce(c.new_designation, c.new_role::text), coalesce(c.reason, ''), '/people/' || c.user_id, 'profile', c.user_id, auth.uid());
end $function$;

CREATE OR REPLACE FUNCTION public.apply_transfer(p_transfer uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare t employee_transfers%rowtype; o uuid;
begin
  select * into t from employee_transfers where id = p_transfer;
  if t.id is null or t.org_id is distinct from current_org() then raise exception 'not found'; end if;
  if not (is_admin() or has_admin_perm('hr.manage') or has_admin_perm('people.manage')) then raise exception 'forbidden'; end if;
  o := t.org_id;
  -- Tell the profiles trigger to stand down: this function sends its own, better message below,
  -- with the reason the transfer recorded. Transaction-local, so it cannot leak into another
  -- statement or another session.
  perform set_config('ghl.transfer_notified', t.user_id::text, true);
  update profiles set department_id = t.to_department_id, manager_id = coalesce(t.to_manager_id, manager_id), team_id = t.to_team_id where id = t.user_id;
  delete from channel_members cm using channels c where cm.channel_id = c.id and cm.user_id = t.user_id and c.type = 'department' and c.department_id = t.from_department_id;
  insert into channel_members (channel_id, user_id) select c.id, t.user_id from channels c where c.type = 'department' and c.department_id = t.to_department_id and not c.archived on conflict do nothing;
  update access_grants set revoked_at = now(), revoked_by = auth.uid() where user_id = t.user_id and resource_type = 'department' and resource_id = t.from_department_id and revoked_at is null;
  update employee_transfers set status = 'applied', applied_at = now(), approved_by = coalesce(approved_by, auth.uid()) where id = p_transfer;
  insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary, old_value, new_value)
  values (o, auth.uid(), 'people.transferred', 'profile', t.user_id, person_name(t.user_id) || ' → ' || (select name from departments where id = t.to_department_id), jsonb_build_object('department_id', t.from_department_id, 'manager_id', t.from_manager_id), jsonb_build_object('department_id', t.to_department_id, 'manager_id', t.to_manager_id));
  insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
  values (t.user_id, 'information', 'You have moved to ' || (select name from departments where id = t.to_department_id), coalesce(t.reason, ''), '/people/' || t.user_id, 'profile', t.user_id, auth.uid());
  if exists (select 1 from workflow_templates where org_id = o and key = 'transfer' and active) then perform start_workflow('transfer', t.user_id, jsonb_build_object('transfer_id', t.id)); end if;
end $function$;

CREATE OR REPLACE FUNCTION public.hire_candidate(p_candidate uuid, p_role role_level DEFAULT 'employee'::role_level, p_designation text DEFAULT NULL::text, p_manager uuid DEFAULT NULL::uuid, p_department uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare c candidates%rowtype; inv uuid; dept uuid;
begin
  if not (is_admin() or has_admin_perm('hr.manage') or has_admin_perm('people.manage')) then raise exception 'forbidden'; end if;
  select * into c from candidates where id = p_candidate;
  if c.id is null or c.org_id is distinct from current_org() then raise exception 'not found'; end if;
  if c.email is null then raise exception 'candidate has no email'; end if;
  dept := coalesce(p_department, (select department_id from job_openings where id = c.job_id));
  insert into invites (org_id, email, full_name, role, department_id, designation, manager_id, invited_by)
  values (c.org_id, lower(c.email), c.full_name, p_role, dept, coalesce(p_designation, (select title from job_openings where id = c.job_id)), p_manager, auth.uid())
  returning id into inv;
  update candidates set stage = 'hired' where id = p_candidate;
  insert into audit_logs (org_id, actor_id, action, entity_type, entity_id, summary) values (c.org_id, auth.uid(), 'hr.hired', 'candidate', c.id, c.full_name || ' → invite ' || lower(c.email));
  return inv;
end $function$;

CREATE OR REPLACE FUNCTION public.attendance_recompute(p_user uuid, p_day date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  e record; open_in timestamptz; open_break timestamptz; worked int := 0; brk int := 0; fin timestamptz; lout timestamptz; md text; o uuid; lout_auto boolean := false;
  wstart time; grace int; late_flag boolean := false; st text;
  cfg jsonb; ot int := 0; ot_from date; planned int; is_working_day boolean; prev_evidence text; prev_ot int;
begin
  select org_id into o from profiles where id = p_user;
  select coalesce((settings->'working_hours'->>'start')::time, time '09:30'), coalesce((settings->'attendance'->>'grace_minutes')::int, 15)
    into wstart, grace from organizations where id = o;
  wstart := coalesce((select w.start_time from work_shift_on(p_user, p_day) w), wstart);
  for e in select * from attendance_events
            where user_id = p_user
              and occurred_at >= (p_day::timestamp at time zone 'Asia/Kolkata')
              and occurred_at <  ((p_day + 2)::timestamp at time zone 'Asia/Kolkata')
              and attendance_work_day(user_id, occurred_at, kind) = p_day
            order by occurred_at loop
    if e.kind = 'clock_in' then
      if fin is null then fin := e.occurred_at; md := e.mode; end if;
      open_in := e.occurred_at;
      lout := null; lout_auto := false;   -- a clock-in re-opens the day
    elsif e.kind = 'clock_out' then
      if open_in is not null then worked := worked + extract(epoch from (e.occurred_at - open_in))/60; open_in := null; end if;
      if open_break is not null then open_break := null; end if;
      lout := e.occurred_at; lout_auto := (e.source = 'auto');
    elsif e.kind = 'break_start' then open_break := e.occurred_at;
    elsif e.kind = 'break_end' then
      if open_break is not null then brk := brk + extract(epoch from (e.occurred_at - open_break))/60; open_break := null; end if;
    end if;
  end loop;
  if fin is null then
    delete from attendance_days where user_id = p_user and day = p_day and status not in ('leave','absent') and corrected_by is null;
    return;
  end if;
  late_flag := (fin at time zone 'Asia/Kolkata')::time > (attendance_expected_start(p_user, p_day, wstart) + (grace * interval '1 minute'));
  st := case when md = 'half_day' then 'half_day' when md in ('remote','field','travel','training') then md when late_flag then 'late' else 'present' end;

  -- Overtime (0093). Days before overtime_from keep whatever is stored (0), so recomputing history
  -- changes nothing.
  select checkout_evidence, overtime_minutes into prev_evidence, prev_ot from attendance_days where user_id = p_user and day = p_day;
  cfg := attendance_org_settings(o);
  ot_from := coalesce(nullif(cfg->>'overtime_from', '')::date, date '2026-12-15');
  if p_day >= ot_from then
    select w.planned_minutes, w.working_day into planned, is_working_day from attendance_day_window(p_user, p_day) w;
    if not coalesce(is_working_day, true) then planned := 0;
    elsif md = 'half_day' then planned := coalesce(planned, 0) / 2;
    end if;
    ot := greatest(greatest(worked - brk, 0) - coalesce(planned, 0), 0);
    if ot < coalesce((cfg->>'overtime_min_minutes')::int, 15) then ot := 0; end if;
    -- A guessed check-out never creates overtime; only a confirmed "still working" does.
    if lout_auto and coalesce(prev_evidence, '') <> 'still_working' then ot := 0; end if;
  else
    ot := coalesce(prev_ot, 0);
  end if;

  insert into attendance_days (org_id, user_id, day, first_in, last_out, minutes_worked, minutes_break, mode, status, late, missing_checkout, overtime_minutes)
  values (o, p_user, p_day, fin, lout, greatest(worked - brk, 0), brk, md, st, late_flag, lout is null or lout_auto, ot)
  on conflict (user_id, day) do update set first_in = excluded.first_in, last_out = excluded.last_out, minutes_worked = excluded.minutes_worked,
    minutes_break = excluded.minutes_break, mode = excluded.mode,
    status = case when attendance_days.corrected_by is not null then attendance_days.status else excluded.status end,
    late = excluded.late, missing_checkout = excluded.missing_checkout,
    overtime_minutes = excluded.overtime_minutes,
    -- evidence describes an automatic close; it means nothing once the person closed the day themselves
    checkout_evidence = case when lout_auto then attendance_days.checkout_evidence else null end,
    -- a day the person closed themselves starts any later reminder cycle from scratch
    reminders_sent   = case when lout is not null and not lout_auto then 0 else attendance_days.reminders_sent end,
    last_reminder_at = case when lout is not null and not lout_auto then null else attendance_days.last_reminder_at end,
    final_notice_at  = case when lout is not null and not lout_auto then null else attendance_days.final_notice_at end;
end $function$;

CREATE OR REPLACE FUNCTION public.request_route()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare mgr uuid; o organizations%rowtype; threshold numeric; fin uuid;
begin
  select * into o from organizations where id = new.org_id;
  if tg_op = 'INSERT' then
    select manager_id into mgr from profiles where id = new.user_id;
    new.approver_id := coalesce(new.approver_id, effective_approver(mgr, 'requests'), (o.settings->>'primary_admin_id')::uuid);
    threshold := coalesce((o.settings->>'expense_second_approval_above')::numeric, 25000);
    if new.kind in ('expense','purchase','travel') and coalesce(new.amount, 0) >= threshold then
      select coalesce(d.head_id, d.on_duty_user_id) into fin from departments d where d.org_id = new.org_id and d.slug = 'finance';
      new.second_approver_id := coalesce(fin, (o.settings->>'primary_admin_id')::uuid);
    end if;
    new.sla_due_at := now() + (coalesce((o.settings->>'request_sla_hours')::int, 48) * interval '1 hour');
    if new.approver_id is not null then
      insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
      values (new.approver_id, 'approval', replace(initcap(new.kind), '_', ' ') || ' request from ' || person_name(new.user_id) || ': ' || new.title, left(coalesce(new.details, ''), 140) || case when new.amount is not null then ' · ₹' || new.amount else '' end, '/requests?tab=approvals', 'request', new.id, new.user_id);
    end if;
    return new;
  end if;
  if new.status is distinct from old.status then
    new.decided_by := coalesce(new.decided_by, auth.uid()); new.decided_at := coalesce(new.decided_at, now());
    if new.status = 'approved' and new.second_approver_id is not null and new.decided_by = new.approver_id and new.second_approver_id <> new.decided_by and coalesce(new.payload->>'second_approved', 'false') <> 'true' then
      new.status := 'pending';
      new.payload := new.payload || jsonb_build_object('first_approved_by', new.decided_by, 'first_approved_at', now());
      new.approver_id := new.second_approver_id;
      new.decided_by := null; new.decided_at := null;
      insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
      values (new.second_approver_id, 'approval', 'Second approval needed: ' || new.title, person_name(new.user_id) || ' · ₹' || coalesce(new.amount::text, '?') || ' · manager approved', '/requests?tab=approvals', 'request', new.id, auth.uid());
      return new;
    end if;
    insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
    values (new.user_id, case when new.status = 'approved' then 'information'::notification_kind else 'action_required'::notification_kind end, 'Request ' || new.status || ': ' || new.title, coalesce(new.decision_note, ''), '/requests', 'request', new.id, auth.uid());
    if new.kind = 'wfh' and new.status = 'approved' then
      insert into calendar_events (org_id, kind, title, starts_at, ends_at, all_day, user_id, created_by) values (new.org_id, 'event', 'WFH · ' || person_name(new.user_id), new.starts_on::timestamptz, coalesce(new.ends_on, new.starts_on)::timestamptz + interval '1 day', true, new.user_id, new.user_id);
    end if;
    if new.kind = 'field_duty' and new.status = 'approved' then
      insert into calendar_events (org_id, kind, title, starts_at, ends_at, all_day, user_id, created_by) values (new.org_id, 'event', 'Field duty · ' || person_name(new.user_id), new.starts_on::timestamptz, coalesce(new.ends_on, new.starts_on)::timestamptz + interval '1 day', true, new.user_id, new.user_id);
    end if;
    if new.kind = 'comp_off' and new.status = 'approved' then
      insert into leave_balances (user_id, leave_type_id, year, allocated)
      select new.user_id, lt.id, extract(year from now())::int, lt.annual_quota + coalesce((new.payload->>'days')::numeric, 1)
        from leave_types lt where lt.org_id = new.org_id and lt.code = 'CO'
      on conflict (user_id, leave_type_id, year) do update set allocated = leave_balances.allocated + coalesce((new.payload->>'days')::numeric, 1);
    end if;
  end if;
  return new;
end $function$;

CREATE OR REPLACE FUNCTION public.seed_default_leave_types(p_org uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare n int;
begin
  if exists (select 1 from leave_types where org_id = p_org) then return 0; end if;
  insert into leave_types (org_id, code, name, annual_quota, paid, requires_hr, color, position) values
    (p_org, 'CL',  'Casual leave',         12, true,  false, '#2563eb', 0),
    (p_org, 'SL',  'Sick leave',           10, true,  false, '#e11d48', 1),
    (p_org, 'EL',  'Earned leave',         15, true,  false, '#059669', 2),
    (p_org, 'CO',  'Comp-off',              0, true,  false, '#f59e0b', 3),
    (p_org, 'ML',  'Maternity / parental',  0, true,  false, '#9333ea', 4),
    (p_org, 'LWP', 'Unpaid leave',          0, false, false, '#64748b', 5),
    (p_org, 'WFH', 'Work from home',        0, true,  false, '#0891b2', 6)
  on conflict (org_id, code) do nothing;
  get diagnostics n = row_count;
  return n;
end $function$;


-- Leave: a requester can ask and withdraw; only someone else decides.
create or replace function public.leave_before_change()
returns trigger language plpgsql security definer set search_path to 'public' as $$
declare direct boolean := auth.uid() is not null and pg_trigger_depth() = 1; lt leave_types%rowtype; alloc numeric; taken numeric;
begin
  if tg_op = 'INSERT' then
    if direct then
      new.status := 'pending'; new.manager_decision := null; new.hr_decision := null; new.decided_by := null; new.decided_at := null;
      new.manager_id := (select manager_id from profiles where id = new.user_id);
    else
      new.manager_id := coalesce(new.manager_id, (select manager_id from profiles where id = new.user_id));
    end if;
    if new.leave_type_id is null then
      new.leave_type_id := (select id from leave_types where org_id = new.org_id and code = 'CL' and active limit 1);
    end if;
    if new.half_day then
      new.ends_on := new.starts_on; new.days := 0.5;
    else
      new.days := leave_days_for(new.user_id, new.starts_on, new.ends_on, false);
      if new.days <= 0 then
        raise exception 'Those dates are company holidays or days off — there is nothing to take leave for';
      end if;
    end if;
    if direct then
      if exists (select 1 from leaves l where l.user_id = new.user_id and l.status in ('pending','approved')
                   and l.starts_on <= new.ends_on and l.ends_on >= new.starts_on and not (l.half_day and new.half_day)) then
        raise exception 'You already have leave covering some of those dates.';
      end if;
      select * into lt from leave_types where id = new.leave_type_id and org_id = new.org_id;
      if lt.id is not null and (lt.annual_quota > 0 or lt.code = 'CO') then
        select coalesce((select allocated from leave_balances b where b.user_id = new.user_id and b.leave_type_id = lt.id and b.year = extract(year from new.starts_on)::int), lt.annual_quota) into alloc;
        select coalesce(sum(days), 0) into taken from leaves l where l.user_id = new.user_id and l.leave_type_id = lt.id and l.status in ('pending','approved') and extract(year from l.starts_on) = extract(year from new.starts_on);
        if taken + new.days > alloc then
          raise exception 'Not enough %: % of % day(s) left. Choose unpaid leave for the rest.', lower(lt.name), greatest(alloc - taken, 0), alloc;
        end if;
      end if;
    end if;
    return new;
  end if;

  if direct then
    if auth.uid() = new.user_id then
      -- The requester may withdraw, and prepare a handover or edit their note. Nothing else.
      if new.manager_decision is distinct from old.manager_decision then raise exception 'You cannot decide your own leave request'; end if;
      if (new.user_id, new.org_id, new.starts_on, new.ends_on, new.days, new.half_day, new.leave_type_id, new.manager_id, new.decided_by, new.decided_at)
         is distinct from (old.user_id, old.org_id, old.starts_on, old.ends_on, old.days, old.half_day, old.leave_type_id, old.manager_id, old.decided_by, old.decided_at) then
        raise exception 'A submitted leave request cannot be changed. Withdraw it and apply again.';
      end if;
      if new.status is distinct from old.status and not (old.status = 'pending' and new.status = 'rejected') then
        raise exception 'You cannot decide your own leave request';
      end if;
    else
      if (new.user_id, new.starts_on, new.ends_on, new.days, new.half_day) is distinct from (old.user_id, old.starts_on, old.ends_on, old.days, old.half_day) then
        raise exception 'The dates of a leave request cannot be changed.';
      end if;
      if new.status is distinct from old.status or new.manager_decision is distinct from old.manager_decision then
        if not coalesce(is_manager_plus() or old.manager_id = auth.uid() or is_manager_of(old.user_id), false) then
          raise exception 'Only the manager can decide this request.';
        end if;
        -- an older screen writes the status alone; treat that as the manager's decision
        if new.manager_decision is not distinct from old.manager_decision and new.status in ('approved','rejected') then
          new.manager_decision := new.status;
        end if;
      end if;
    end if;
  end if;
  new.hr_decision := old.hr_decision;
  if new.manager_decision is distinct from old.manager_decision then
    if new.manager_decision = 'approved' then new.status := 'approved';
    elsif new.manager_decision in ('rejected','changes_requested') then new.status := new.manager_decision;
    end if;
    if new.manager_decision is not null then new.decided_by := auth.uid(); new.decided_at := now(); end if;
  end if;
  return new;
end $$;

-- Approvals: the requester may withdraw; only the approver or an administrator decides.
create or replace function public.approvals_guard()
returns trigger language plpgsql security definer set search_path to 'public' as $$
begin
  if auth.uid() is null or pg_trigger_depth() > 1 then return new; end if;
  if tg_op = 'INSERT' then
    new.status := 'pending'; new.decided_at := null;
    return new;
  end if;
  if old.requested_by = auth.uid() and old.approver_id is distinct from auth.uid() then
    if new.approver_id is distinct from old.approver_id and not is_admin() then raise exception 'Only the approver can pass this request on.'; end if;
    if new.status is distinct from old.status and not (old.status = 'pending' and new.status = 'rejected') then
      raise exception 'You cannot decide your own request.';
    end if;
  elsif not coalesce(old.approver_id = auth.uid() or is_admin(), false) then
    raise exception 'Only the approver can decide this request.';
  end if;
  return new;
end $$;
revoke execute on function public.approvals_guard() from public, anon, authenticated;
drop trigger if exists approvals_a_guard on public.approvals;
create trigger approvals_a_guard before insert or update on public.approvals for each row execute function public.approvals_guard();

-- Files: you can open what you uploaded or what you can already see in the app.
drop policy if exists files_bucket_read on storage.objects;
create policy files_bucket_read on storage.objects for select to authenticated using (
  bucket_id in ('files','chat') and public.is_active_member() and (
    owner = auth.uid()
    or (bucket_id = 'files' and exists (select 1 from public.file_versions v where v.storage_path = objects.name))
    or (bucket_id = 'chat' and case
          when (storage.foldername(name))[1] = 'help' then exists (select 1 from public.help_requests h where h.id::text = (storage.foldername(objects.name))[2])
          else exists (select 1 from public.channels c where c.id::text = (storage.foldername(objects.name))[1] and public.can_view_channel(c.id))
        end)
  ));
drop policy if exists files_bucket_delete on storage.objects;
create policy files_bucket_delete on storage.objects for delete to authenticated using (
  bucket_id in ('files','chat') and (
    owner = auth.uid()
    or (public.is_manager_plus() and (
          (bucket_id = 'files' and exists (select 1 from public.file_versions v where v.storage_path = objects.name))
          or (bucket_id = 'chat' and exists (select 1 from public.channels c where c.id::text = (storage.foldername(objects.name))[1] and public.can_view_channel(c.id)))))
  ));
drop policy if exists hr_bucket_read on storage.objects;
create policy hr_bucket_read on storage.objects for select to authenticated using (
  bucket_id = 'hr' and (
    (storage.foldername(name))[1] = auth.uid()::text
    or (public.is_hr() and exists (select 1 from public.profiles p where p.id::text = (storage.foldername(objects.name))[1] and p.org_id = public.current_org()))
    or ((storage.foldername(name))[1] = 'candidates' and public.is_manager_plus() and exists (select 1 from public.profiles p where p.id = objects.owner and p.org_id = public.current_org()))
  ));
drop policy if exists hr_bucket_delete on storage.objects;
create policy hr_bucket_delete on storage.objects for delete to authenticated using (
  bucket_id = 'hr' and public.is_hr() and exists (select 1 from public.profiles p where p.id::text = (storage.foldername(objects.name))[1] and p.org_id = public.current_org()));
drop policy if exists avatars_write on storage.objects;
create policy avatars_write on storage.objects for insert to authenticated with check (
  bucket_id = 'avatars' and ((storage.foldername(name))[1] = auth.uid()::text
    or (public.is_hr() and exists (select 1 from public.profiles p where p.id::text = (storage.foldername(objects.name))[1] and p.org_id = public.current_org()))));

-- A future last working day now disables the account when it arrives.
create or replace function public.apply_due_exits()
returns int language plpgsql security definer set search_path to 'public' as $$
declare r record; n int := 0;
begin
  for r in select id from profiles where exit_on is not null and exit_on <= (now() at time zone 'Asia/Kolkata')::date and is_active loop
    update profiles set is_active = false, status = 'exited', presence = 'offline' where id = r.id;
    delete from channel_members cm using channels ch where cm.channel_id = ch.id and cm.user_id = r.id and ch.visibility <> 'company_open' and ch.type <> 'dm';
    delete from project_members where user_id = r.id;
    update access_grants set revoked_at = now() where user_id = r.id and revoked_at is null;
    n := n + 1;
  end loop;
  return n;
end $$;
revoke execute on function public.apply_due_exits() from public, anon, authenticated;
select cron.schedule('ghl_apply_exits', '40 18 * * *', 'select public.apply_due_exits()');

update leave_types set requires_hr = false where requires_hr;
