-- 0102 — a leave's reason and notes are private to the employee, their managers and HR.
--
-- leaves_read lets every active member of a company read every leave row — which is what lets people see
-- who is away — but the reason (leaves.note), the manager's note and the decision note came with it. A
-- reason can be medical or personal. Everybody could read everybody's.
--
-- RLS is per row, so it cannot hide one column of a row people are meant to see. And a column privilege
-- is not enough: `leaves` is in the realtime publication and Realtime broadcasts the whole row to anyone
-- who can see it. So the three text columns move to their own table, leave_notes, with its own policy,
-- outside the publication. The leaves row itself — who, which type, which dates, status — is unchanged
-- and still readable by everyone, so "who is on leave" works as before.
--
-- Nothing that WRITES a note changes: a BEFORE trigger on leaves moves any incoming note / manager_note /
-- decision_note into leave_notes and leaves NULL in the row, before the row is written (so the write-ahead
-- log, which Realtime reads, never contains the text). Readers load the notes from leave_notes, where RLS
-- returns only what the caller may read.
--
-- Who may read a leave's notes: the employee; their manager, secondary manager or department head; the
-- manager recorded on the leave; HR (hr.manage / people.manage), people holding leave.approve,
-- directors and above, and members of the company's HR department.
-- leaves.handover stays on the row: it names a backup and tasks, not a reason, and restore_handovers()
-- reads it.

create table if not exists leave_notes (
  leave_id uuid primary key references leaves(id) on delete cascade deferrable initially deferred,
  org_id uuid not null,
  user_id uuid not null,
  note text,
  manager_note text,
  decision_note text,
  updated_at timestamptz not null default now()
);
create index if not exists leave_notes_org_idx on leave_notes(org_id);
alter table leave_notes enable row level security;

create or replace function can_read_leave_notes(p_user uuid, p_org uuid, p_leave uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(
    p_org = current_org() and (
      p_user = auth.uid()
      or exists (select 1 from leaves l where l.id = p_leave and l.manager_id = auth.uid())
      or is_manager_of(p_user)
      or is_hr()
      or has_admin_perm('leave.approve')
      or exists (select 1 from profiles me join departments d on d.id = me.department_id where me.id = auth.uid() and d.slug = 'hr' and d.org_id = me.org_id)
    ), false)
$$;
revoke execute on function can_read_leave_notes(uuid, uuid, uuid) from public, anon;
grant execute on function can_read_leave_notes(uuid, uuid, uuid) to authenticated;

drop policy if exists ln_read on leave_notes;
create policy ln_read on leave_notes for select to authenticated using (can_read_leave_notes(user_id, org_id, leave_id));
revoke all on leave_notes from anon, authenticated;
grant select on leave_notes to authenticated;   -- no write policy and no write grant: only the trigger below writes

-- ------------------------------------------------------------------ the split
create or replace function leaves_split_notes() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.note is not null or new.manager_note is not null or new.decision_note is not null then
    insert into leave_notes (leave_id, org_id, user_id, note, manager_note, decision_note)
    values (new.id, new.org_id, new.user_id, new.note, new.manager_note, new.decision_note)
    on conflict (leave_id) do update
      set note = coalesce(excluded.note, leave_notes.note),
          manager_note = coalesce(excluded.manager_note, leave_notes.manager_note),
          decision_note = coalesce(excluded.decision_note, leave_notes.decision_note),
          updated_at = now();
    new.note := null; new.manager_note := null; new.decision_note := null;
  end if;
  return new;
end $$;
revoke execute on function leaves_split_notes() from public, anon, authenticated;

-- Backfill what is already there, then clear it from the rows everybody can read.
insert into leave_notes (leave_id, org_id, user_id, note, manager_note, decision_note)
select id, org_id, user_id, note, manager_note, decision_note from leaves
 where note is not null or manager_note is not null or decision_note is not null
on conflict (leave_id) do nothing;

update leaves set note = null, manager_note = null, decision_note = null
 where note is not null or manager_note is not null or decision_note is not null;

drop trigger if exists leaves_a_split_notes on leaves;
create trigger leaves_a_split_notes before insert or update on leaves
  for each row execute function leaves_split_notes();

-- ------------------------------------------- notifications read the note from where it lives now
create or replace function leave_notify() returns trigger
language plpgsql security definer set search_path = public, extensions as $$
declare mgr uuid; nm text; v_note text;
begin
  select manager_id, full_name into mgr, nm from profiles where id = new.user_id;
  select note into v_note from leave_notes where leave_id = new.id;
  if tg_op = 'INSERT' then
    if mgr is not null then
      insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
      values (mgr, 'approval', 'Leave request from ' || coalesce(nm,'an employee'),
              to_char(new.starts_on,'DD Mon') || ' – ' || to_char(new.ends_on,'DD Mon') || coalesce(' · ' || v_note, ''),
              '/calendar?tab=leave', 'leave', new.id, new.user_id);
    end if;
  elsif new.status is distinct from old.status then
    insert into notifications (user_id, kind, title, body, link, entity_type, entity_id, actor_id)
    values (new.user_id, 'information', 'Leave ' || replace(new.status::text,'_',' ') || ': ' || to_char(new.starts_on,'DD Mon') || ' – ' || to_char(new.ends_on,'DD Mon'),
            v_note, '/calendar?tab=leave', 'leave', new.id, auth.uid());
    if new.status = 'approved' then
      insert into calendar_events (org_id, kind, title, starts_at, ends_at, all_day, user_id, created_by)
      values (new.org_id, 'leave', coalesce(nm,'Leave') || ' — on leave', new.starts_on::timestamptz, new.ends_on::timestamptz + interval '1 day', true, new.user_id, auth.uid());
    end if;
  end if;
  return new;
end $$;
