-- 0101 — the manager's note on a leave request is kept apart from HR's.
--
-- leaves.decision_note was the only note column, shared by both steps: a manager approved with "cover
-- arranged with Ravi", then HR decided and wrote over it, so whoever reviewed the request next saw only
-- the last note. manager_note keeps the manager's words; decision_note stays the final decision's note
-- (it is what every existing screen already reads, so nothing that reads it changes).
--
-- Backfill: where a manager decided and HR has not (the manager's decision is the only one on record),
-- decision_note is the manager's, so copy it across. Where HR also decided, the manager's note was
-- already overwritten and cannot be recovered; those rows are left empty rather than guessed.

alter table leaves add column if not exists manager_note text check (char_length(manager_note) <= 500);
comment on column leaves.manager_note is 'The manager''s note with their decision. decision_note holds the final decision''s note (HR''s where HR decided).';

update leaves
   set manager_note = decision_note
 where manager_note is null and decision_note is not null
   and manager_decision in ('approved','rejected','changes_requested') and hr_decision is null
   and decision_note not in ('Withdrawn by employee', 'Cancelled by employee');
