-- 0092 — A reminder stops saying "you have not clocked out" once you have (2026-12-15).
--
-- Reported: "I clocked out on my phone, and the next day the app still told me I had not."
-- Investigated against the server log and the database before changing anything:
--   * Clock-in and clock-out are device-agnostic: clock() keys the session on auth.uid() and the IST
--     work day, under a per-person lock, so a clock-out from any device closes the same open session
--     and writes the same attendance_days row. Production shows it working across devices (e.g. iPhone
--     in → desktop out on 3 Dec; Android in → desktop out on 11, 12 and 14 Dec), and no clock request
--     in December failed except two "already clocked out" double-clicks.
--   * The days the reporter saw flagged had NO clock-out from any device — the phone was not signed in
--     (10 Dec, it opened on the sign-in page) or not used — so the nightly close was correct.
--   * But a real defect sat next to it: the "Still working?" reminder (attendance_cron_tick, 30 min
--     after shift end) was never withdrawn. Somebody who then clocked out still had it unread the next
--     morning, saying they had not clocked out. 27 times in 30 days; 25 still unread. The morning
--     "Forgot to check in?" had the same shape.
--
-- Fix: clocking out marks that session's unread "Still working?" read; clocking in marks that day's
-- unread "Forgot to check in?" read. A read notification stays in the history (Inbox → Archive); it just
-- stops counting as something to act on. Nothing about clock(), the attendance rows or the hours changes.
-- The existing stale ones are withdrawn the same way, plus the two "We closed your day for 10 Dec" left
-- by the region move (0085 removed those automatic closes, the notices stayed).

create or replace function attendance_withdraw_reminders() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.kind = 'clock_out' and new.source is distinct from 'auto' then
    update notifications set read_at = now()
     where user_id = new.user_id and entity_type = 'checkout_reminder' and read_at is null
       and created_at <= new.occurred_at + interval '1 minute' and created_at >= new.occurred_at - interval '20 hours';
  elsif new.kind = 'clock_in' then
    update notifications set read_at = now()
     where user_id = new.user_id and entity_type = 'attendance_missing' and read_at is null
       and created_at >= ((new.occurred_at at time zone 'Asia/Kolkata')::date::timestamp at time zone 'Asia/Kolkata');
  end if;
  return null;
exception when others then
  return null;  -- withdrawing a reminder must never fail a clock action
end $$;

revoke execute on function attendance_withdraw_reminders() from public, anon, authenticated;

drop trigger if exists attendance_events_withdraw_reminders on attendance_events;
create trigger attendance_events_withdraw_reminders after insert on attendance_events
  for each row execute function attendance_withdraw_reminders();

-- Existing reminders that a later clock action already answered.
update notifications n set read_at = now()
 where n.entity_type = 'checkout_reminder' and n.read_at is null
   and exists (select 1 from attendance_events e where e.user_id = n.user_id and e.kind = 'clock_out' and e.source <> 'auto'
                and e.occurred_at >= n.created_at - interval '1 minute' and e.occurred_at < n.created_at + interval '20 hours');

update notifications n set read_at = now()
 where n.entity_type = 'attendance_missing' and n.read_at is null
   and exists (select 1 from attendance_events e where e.user_id = n.user_id and e.kind = 'clock_in'
                and (e.occurred_at at time zone 'Asia/Kolkata')::date = (n.created_at at time zone 'Asia/Kolkata')::date);

-- "We closed your day" for a day that has no automatic close any more (removed by 0085).
update notifications n set read_at = now()
 where n.entity_type = 'auto_checkout' and n.read_at is null
   and not exists (select 1 from attendance_events e where e.user_id = n.user_id and e.kind = 'clock_out' and e.source = 'auto'
                    and e.created_at between n.created_at - interval '5 minutes' and n.created_at + interval '5 minutes');
