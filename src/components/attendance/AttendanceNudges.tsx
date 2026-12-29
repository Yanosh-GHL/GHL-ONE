"use client";

import * as React from "react";
import { usePathname } from "next/navigation";
import { Clock, Loader2, LogOut, Send, X } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Button, Input } from "@/components/ui";
import { useSession } from "@/components/providers/SessionProvider";
import { fmtClock, cn } from "@/lib/utils";
import { ClockFailure, useClockController } from "./ClockWidget";
import { dayLabel, istDay, istTime } from "./attendanceUtils";
import { onAttendanceChange } from "./attendanceLive";
import { PushOptInPrompt } from "@/components/notifications/PushOptIn";

/**
 * Two attendance prompts that exist because a forgotten clock-out is otherwise only discovered the
 * next day, from a notification saying the day was closed at a guessed time:
 *  - StillClockedIn: after your shift has ended, while you are still clocked in, every page says so
 *    and offers Clock out, or "Still working" for 1 h / 2 h / until you clock out. That answer is
 *    recorded (confirm_still_working, 0093): reminders on every device pause until then, and if the
 *    day is later closed automatically the time is based on it.
 *  - AutoClosedFollowUp: when the nightly job closed one of your days, ask once what time you
 *    actually left and send it to HR as an ordinary correction request. Nothing is changed until
 *    HR applies it (correct_checkout_time, audited).
 */
export function AttendanceNudges({ className }: { className?: string }) {
  return (
    <>
      <StillClockedIn className={className} />
      <AutoClosedFollowUp className={className} />
    </>
  );
}

/* --------------------------------------------------------------- shift end */
const istHM = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false });
const toMin = (hm: string) => { const [h, m] = hm.split(":").map(Number); return h * 60 + (m || 0); };

function useShift() {
  const { profile } = useSession();
  const shiftId = (profile as { shift_id?: string | null }).shift_id ?? null;
  const [shift, setShift] = React.useState<{ start: string; end: string } | null>(null);
  React.useEffect(() => {
    let alive = true;
    if (!shiftId) { const t = setTimeout(() => alive && setShift({ start: "09:30", end: "18:30" }), 0); return () => { alive = false; clearTimeout(t); }; }
    createClient().from("shifts").select("start_time,end_time").eq("id", shiftId).maybeSingle().then(({ data }) => {
      if (alive) setShift({ start: (data?.start_time || "09:30").slice(0, 5), end: (data?.end_time || "18:30").slice(0, 5) });
    });
    return () => { alive = false; };
  }, [shiftId]);
  return shift;
}

/** The open day's "working until" (0093), kept in step with the database and the other devices. */
function useWorkingUntil() {
  const { profile } = useSession();
  const [state, setState] = React.useState<{ until: number | null; round: number }>({ until: null, round: 0 });
  const round = state.round;
  React.useEffect(() => onAttendanceChange(profile.id, () => setState((s) => ({ ...s, round: s.round + 1 }))), [profile.id]);
  React.useEffect(() => {
    let alive = true;
    createClient().from("attendance_days").select("working_until").eq("user_id", profile.id).not("first_in", "is", null).is("last_out", null)
      .order("day", { ascending: false }).limit(1).maybeSingle()
      .then(({ data }) => { if (alive) setState((s) => ({ ...s, until: data?.working_until ? new Date(data.working_until).getTime() : null })); });
    return () => { alive = false; };
  }, [profile.id, round]);
  const set = React.useCallback((until: number | null) => setState((s) => ({ ...s, until })), []);
  return [state.until, set] as const;
}

const STILL_WORKING_CHOICES: { label: string; minutes: number | null }[] = [
  { label: "1 h", minutes: 60 },
  { label: "2 h", minutes: 120 },
  { label: "Until I clock out", minutes: null },
];

function StillClockedIn({ className }: { className?: string }) {
  const c = useClockController();
  const shift = useShift();
  const s = c.snapshot;
  const [workingUntil, setWorkingUntil] = useWorkingUntil();
  const [saving, setSaving] = React.useState<number | null | "none">("none");
  const [error, setError] = React.useState<string | null>(null);
  const [note, setNote] = React.useState<string | null>(null);
  if (!s || !shift || (s.phase !== "in" && s.phase !== "break")) return null;
  // Overnight shifts (end at or before start) are left alone: "after the end" is the next morning.
  if (toMin(shift.end) <= toMin(shift.start)) return null;
  const nowMin = toMin(istHM.format(new Date(c.now)));
  if (nowMin < toMin(shift.end)) return null;
  // Only for a session that started today — yesterday's open day is the nightly job's business.
  if (!s.firstIn || istDay(s.firstIn) !== istDay(new Date(c.now))) return null;
  // They said they are still working: say nothing until that time, on every device.
  if (workingUntil && c.now < workingUntil && !c.failure) {
    if (!note) return null;
    return (
      <div className={cn("card px-[var(--s3)] py-2 text-sm flex items-center gap-2", className)} role="status">
        <Clock size={14} className="text-muted shrink-0" /> <span className="flex-1">{note}</span>
        <button type="button" onClick={() => setNote(null)} className="text-muted hover:text-[var(--fg)]" aria-label="Dismiss"><X size={14} /></button>
      </div>
    );
  }

  async function stillWorking(minutes: number | null) {
    setSaving(minutes);
    setError(null);
    try {
      const { data, error: err } = await createClient().rpc("confirm_still_working", { p_minutes: minutes });
      if (err) { setError(err.message); return; }
      const j = (data || {}) as { working_until?: string; close_at?: string };
      const until = j.working_until ? new Date(j.working_until).getTime() : Date.now() + 60 * 60 * 1000;
      setWorkingUntil(until);
      setNote(minutes === null
        ? `Noted — no more reminders today. If you forget to clock out, your day closes at ${j.close_at ? istTime(j.close_at) : "the automatic time"}.`
        : `Noted — we will check again at ${istTime(new Date(until).toISOString())}. Clock out when you finish.`);
    } finally {
      setSaving("none");
    }
  }
  const clockingOut = c.busy && c.pending === "clock_out";
  const busy = c.busy || saving !== "none";
  return (
    <div className={cn("card px-[var(--s3)] py-2.5 border-[var(--warn)]", className)} role="status">
      <div className="flex items-center gap-2 flex-wrap text-sm">
        <Clock size={15} className="text-[var(--warn)] shrink-0" />
        <span className="flex-1 min-w-[12rem]">You are still clocked in — your shift ended at <span className="num">{fmtClock(shift.end)}</span>. Clock out before you leave so your day is recorded correctly.</span>
        <Button size="sm" variant="danger" onClick={() => c.act("clock_out")} disabled={busy} aria-busy={clockingOut}>
          {clockingOut ? <><Loader2 size={14} className="animate-spin" /> Saving…</> : <><LogOut size={14} /> Clock out</>}
        </Button>
        <span className="flex items-center gap-1 flex-wrap">
          <span className="text-xs text-muted">Still working:</span>
          {STILL_WORKING_CHOICES.map((o) => (
            <Button key={o.label} size="sm" variant="ghost" onClick={() => stillWorking(o.minutes)} disabled={busy} loading={saving === o.minutes}>{o.label}</Button>
          ))}
        </span>
      </div>
      {error && <div role="alert" className="text-xs text-danger mt-1.5">{error}</div>}
      <ClockFailure failure={c.failure} busy={c.busy} onRetry={c.retry} onDismiss={c.dismiss} className="mt-2" />
      <PushOptInPrompt className="mt-2 mb-0" />
    </div>
  );
}

/* ------------------------------------------------------- auto-closed follow-up */
const DISMISS_KEY = "ghl.autoclose.answered";
const FOLLOW_UP_PATHS = ["/", "/my-work", "/attendance"];
const LOOKBACK_DAYS = 31;

type AutoClosed = { day: string; autoOut: string };

function readAnswered(): string[] {
  try { return JSON.parse(window.localStorage.getItem(DISMISS_KEY) || "[]") as string[]; } catch { return []; }
}
function markAnswered(day: string) {
  try { window.localStorage.setItem(DISMISS_KEY, JSON.stringify([...readAnswered().filter((d) => d !== day), day].slice(-30))); } catch { /* private mode */ }
}

function AutoClosedFollowUp({ className }: { className?: string }) {
  const { profile } = useSession();
  const pathname = usePathname();
  const shift = useShift();
  const show = FOLLOW_UP_PATHS.includes(pathname);
  const [item, setItem] = React.useState<AutoClosed | null>(null);
  const [time, setTime] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [done, setDone] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [round, setRound] = React.useState(0);

  React.useEffect(() => {
    if (!show) return;
    let alive = true;
    const supabase = createClient();
    // A month back, so a day closed automatically early in the month is still asked about.
    const since = new Date(Date.now() - LOOKBACK_DAYS * 86400000).toISOString();
    Promise.all([
      supabase.from("attendance_events").select("occurred_at").eq("user_id", profile.id).eq("kind", "clock_out").eq("source", "auto").gte("occurred_at", since).order("occurred_at", { ascending: false }).limit(60),
      supabase.from("help_requests").select("form_data").eq("requester_id", profile.id).eq("title", "Attendance correction").gte("created_at", since).limit(200),
    ]).then(([auto, reqs]) => {
      if (!alive) return;
      const asked = new Set((reqs.data || []).map((r) => (r.form_data as { day?: string } | null)?.day).filter(Boolean) as string[]);
      const answered = new Set(readAnswered());
      const next = (auto.data || []).map((e) => ({ day: istDay(e.occurred_at), autoOut: istTime(e.occurred_at) })).find((x) => !asked.has(x.day) && !answered.has(x.day));
      setItem(next || null);
    });
    return () => { alive = false; };
  }, [show, profile.id, round]);

  if (!show || (!item && !done)) return null;
  if (done) {
    return (
      <div className={cn("card px-[var(--s3)] py-2.5 text-sm flex items-center gap-2", className)} role="status">
        <Send size={14} className="text-[var(--success)] shrink-0" /> <span className="flex-1">{done}</span>
        <button type="button" onClick={() => { setDone(null); setRound((r) => r + 1); }} className="text-muted hover:text-[var(--fg)]" aria-label="Dismiss"><X size={14} /></button>
      </div>
    );
  }
  if (!item) return null;
  const label = dayLabel(item.day, { weekday: "short", day: "numeric", month: "short" });
  const value = time || shift?.end || "";

  function dismiss() { if (!item) return; markAnswered(item.day); setItem(null); setRound((r) => r + 1); }

  async function send() {
    if (!item) return;
    if (!/^\d{2}:\d{2}$/.test(value)) { setError("Enter the time you left, e.g. 18:05"); return; }
    if (value <= item.autoOut && toMin(value) < toMin(item.autoOut)) { setError(`That is before ${item.autoOut}, the time it was closed. If ${item.autoOut} is right, press "That's right".`); return; }
    setBusy(true);
    setError(null);
    try {
      const supabase = createClient();
      const { data: hr } = await supabase.from("departments").select("id").eq("slug", "hr").maybeSingle();
      if (!hr) { setError("The HR department is not set up yet — ask an administrator."); return; }
      const { data: service } = await supabase.from("service_catalog").select("id").eq("department_id", hr.id).eq("name", "Attendance correction").eq("active", true).maybeSingle();
      const { data, error: err } = await supabase.from("help_requests").insert({
        org_id: profile.org_id!, department_id: hr.id, service_id: service?.id ?? null, requester_id: profile.id, requester_department_id: profile.department_id,
        title: "Attendance correction",
        details: `${dayLabel(item.day, { weekday: "long", day: "numeric", month: "long", year: "numeric" })}: I left at ${value}. The day was closed automatically at ${item.autoOut} because no check-out was recorded. Please correct the check-out time (Attendance → Corrections → Correct a day → Check-out time).`,
        form_data: { day: item.day, what: `Check-out ${fmtClock(value)} (closed automatically at ${item.autoOut})`, actual_out: value, auto_out: item.autoOut, kind: "checkout_time" },
        priority: "normal",
      }).select("id").maybeSingle();
      if (err) { setError(err.message); return; }
      if (!data) { setError("The request was not saved — you may not have permission. Try Attendance → Corrections."); return; }
      markAnswered(item.day);
      setItem(null);
      setDone(`Sent to HR: ${label}, left at ${value}. You will be notified when it is corrected.`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={cn("card px-[var(--s3)] py-2.5", className)} role="region" aria-label="Automatic check-out">
      <div className="flex items-start gap-2 text-sm flex-wrap">
        <Clock size={15} className="text-muted shrink-0 mt-0.5" />
        <div className="flex-1 min-w-[14rem]">
          Your day on <b>{label}</b> was closed automatically at <span className="num">{item.autoOut}</span> because no check-out was recorded. What time did you actually leave?
          <div className="text-[11px] text-muted mt-0.5">Goes to HR as a correction request. Nothing changes until they apply it, and you will see their note.</div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <Input type="time" value={value} onChange={(e) => setTime(e.target.value)} className="w-[7.5rem]" aria-label="Time you left" />
          <Button size="sm" variant="primary" onClick={send} loading={busy}><Send size={14} /> Send to HR</Button>
          <Button size="sm" variant="ghost" onClick={dismiss} disabled={busy}>That&apos;s right</Button>
        </div>
      </div>
      {error && <div role="alert" className="text-xs text-danger mt-1.5">{error}</div>}
    </div>
  );
}
