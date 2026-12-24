"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { AlertTriangle, Check, Clock, Coffee, Loader2, LogIn, LogOut, MapPin, Play, RotateCcw, ShieldCheck, ChevronRight, UserX, X } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Button, Card, CardHeader, Modal, Pill, Skeleton, Textarea, useToast } from "@/components/ui";
import { cn, type Tables } from "@/lib/utils";
import { useClock, type TodayAbsence } from "./useClock";
import { ABSENCE_REASONS, absenceText, fmtMinutes, istTime, MODES, MODE_LABEL, SHARE_LOCATION_KEY, type AbsenceReason, EARLY_REASONS, type EarlyKind, type EarlyReason, type ClockKind, type ClockMode, type ClockSnapshot } from "./attendanceUtils";

/* ------------------------------------------------------------ helpers */
function phaseLabel(s: ClockSnapshot) {
  if (s.phase === "in") return `In since ${istTime(s.firstIn)}`;
  if (s.phase === "break") return `On a break since ${istTime(s.since)}`;
  if (s.phase === "done") return `Out at ${istTime(s.lastOut)}`;
  return "Not clocked in";
}
function phaseTone(s: ClockSnapshot | null) {
  if (!s) return "tone-muted";
  return s.phase === "in" ? "tone-success" : s.phase === "break" ? "tone-warn" : s.phase === "done" ? "tone-neutral" : "tone-muted";
}
function readSharePref() {
  try {
    return typeof window !== "undefined" && window.localStorage.getItem(SHARE_LOCATION_KEY) === "1";
  } catch {
    return false;
  }
}

export function TransparencyNote({ className }: { className?: string }) {
  return (
    <div className={cn("flex items-center gap-1.5 text-[11px] text-muted", className)}>
      <ShieldCheck size={12} className="shrink-0" /> Visible to you, your manager and HR. Nothing else is tracked.
    </div>
  );
}

/* ------------------------------------------------------ clock-in modal */
/** Mode chooser + optional note + explicit, remembered, opt-in location share. Only mounts when opened (client-side). */
export function ClockInModal({ open, onClose, onSubmit, busy, defaultMode }: { open: boolean; onClose: () => void; onSubmit: (mode: ClockMode, note: string, share: boolean) => Promise<void>; busy: boolean; defaultMode?: ClockMode | null }) {
  return (
    <Modal open={open} onClose={onClose} title={<span className="inline-flex items-center gap-2"><LogIn size={15} className="text-muted" /> Clock in</span>} width={520}>
      {open && <ClockInForm onClose={onClose} onSubmit={onSubmit} busy={busy} defaultMode={defaultMode} />}
    </Modal>
  );
}

function ClockInForm({ onClose, onSubmit, busy, defaultMode }: { onClose: () => void; onSubmit: (mode: ClockMode, note: string, share: boolean) => Promise<void>; busy: boolean; defaultMode?: ClockMode | null }) {
  const [mode, setMode] = React.useState<ClockMode>(defaultMode || "office");
  const [note, setNote] = React.useState("");
  const [share, setShare] = React.useState<boolean>(() => readSharePref());
  const geoAvailable = React.useSyncExternalStore(() => () => {}, () => typeof navigator !== "undefined" && !!navigator.geolocation, () => true);

  function toggleShare(v: boolean) {
    setShare(v);
    try { window.localStorage.setItem(SHARE_LOCATION_KEY, v ? "1" : "0"); } catch { /* private mode */ }
  }

  return (
    <form
      onSubmit={(e) => { e.preventDefault(); onSubmit(mode, note, share); }}
      className="space-y-[var(--s3)]"
    >
      <div>
        <div className="label">Where are you working from today?</div>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {MODES.map((m) => (
            <button key={m.key} type="button" onClick={() => setMode(m.key)} className={cn("text-left rounded-[var(--radius-sm)] border p-2.5 transition-colors", mode === m.key ? "border-[var(--brand)] bg-[var(--info-bg)]" : "hover:border-[var(--line-strong)]")}>
              <div className="flex items-center gap-1.5 text-sm font-medium">{mode === m.key && <Check size={13} className="text-[var(--brand-2)]" />}{m.label}</div>
              <div className="text-[11px] text-muted mt-0.5 leading-snug">{m.hint}</div>
            </button>
          ))}
        </div>
      </div>
      <label className="block">
        <span className="label">Note <span className="text-muted font-normal">(optional)</span></span>
        <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Client meeting at Anna Nagar till noon" style={{ minHeight: 56 }} maxLength={280} />
      </label>
      <label className={cn("flex items-start gap-2.5 rounded-[var(--radius-sm)] border p-2.5 cursor-pointer", share ? "border-[var(--brand)] bg-[var(--info-bg)]" : "", !geoAvailable && "opacity-60")}>
        <input type="checkbox" checked={share} disabled={!geoAvailable} onChange={(e) => toggleShare(e.target.checked)} className="accent-[var(--brand)] mt-0.5" />
        <span className="min-w-0">
          <span className="flex items-center gap-1.5 text-sm font-medium"><MapPin size={13} className="text-muted" /> Share my location for this check-in</span>
          <span className="block text-[11px] text-muted mt-0.5 leading-snug">
            {geoAvailable ? "Captured once, right now, from your browser — never continuously. Off by default; your choice is remembered on this device." : "Location is not available in this browser."}
          </span>
        </span>
      </label>
      <TransparencyNote />
      <div className="flex items-center justify-end gap-2 pt-1">
        <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="primary" loading={busy}><LogIn size={14} /> Clock in · {MODE_LABEL[mode]}</Button>
      </div>
    </form>
  );
}

/* --------------------------------------------------------- break modal */
type BreakTypeRow = Pick<Tables<"break_types">, "id" | "key" | "name" | "max_minutes" | "paid" | "requires_note" | "color">;

/** Break-type picker (from `break_types`) + optional note. Limits and coverage are enforced by the `clock` RPC. */
export function BreakModal({ open, onClose, onSubmit, busy }: { open: boolean; onClose: () => void; onSubmit: (type: string, note: string) => Promise<void>; busy: boolean }) {
  return (
    <Modal open={open} onClose={onClose} title={<span className="inline-flex items-center gap-2"><Coffee size={15} className="text-muted" /> Start a break</span>} width={480}>
      {open && <BreakForm onClose={onClose} onSubmit={onSubmit} busy={busy} />}
    </Modal>
  );
}

function BreakForm({ onClose, onSubmit, busy }: { onClose: () => void; onSubmit: (type: string, note: string) => Promise<void>; busy: boolean }) {
  const [types, setTypes] = React.useState<BreakTypeRow[] | null>(null);
  const [type, setType] = React.useState<string>("");
  const [note, setNote] = React.useState("");
  React.useEffect(() => {
    let alive = true;
    createClient().from("break_types").select("id,key,name,max_minutes,paid,requires_note,color").eq("active", true).order("sort_order").then(({ data }) => {
      if (!alive) return;
      const list = (data || []) as BreakTypeRow[];
      setTypes(list);
      setType((t) => t || list.find((x) => x.key === "tea")?.key || list[0]?.key || "tea");
    });
    return () => { alive = false; };
  }, []);
  const chosen = types?.find((t) => t.key === type);
  const needsNote = !!chosen?.requires_note;
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (needsNote && !note.trim()) return; onSubmit(type || "tea", note); }} className="space-y-[var(--s3)]">
      <div>
        <div className="label">What kind of break?</div>
        {!types ? (
          <div className="grid grid-cols-2 gap-2"><Skeleton className="h-12" /><Skeleton className="h-12" /></div>
        ) : types.length === 0 ? (
          <div className="text-xs text-muted">No break types are set up — a standard 15-minute break will be recorded.</div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {types.map((t) => (
              <button key={t.id} type="button" onClick={() => setType(t.key)} className={cn("text-left rounded-[var(--radius-sm)] border p-2.5 transition-colors", type === t.key ? "border-[var(--brand)] bg-[var(--info-bg)]" : "hover:border-[var(--line-strong)]")}>
                <div className="flex items-center gap-1.5 text-sm font-medium"><span className="w-2 h-2 rounded-full shrink-0" style={{ background: t.color }} />{t.name}</div>
                <div className="text-[11px] text-muted mt-0.5 leading-snug num">up to {t.max_minutes} min{t.paid ? "" : " · unpaid"}{t.requires_note ? " · note needed" : ""}</div>
              </button>
            ))}
          </div>
        )}
      </div>
      <label className="block">
        <span className="label">Note {needsNote ? <span className="text-danger">(required for this break type)</span> : <span className="text-muted font-normal">(optional)</span>}</span>
        <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder={needsNote ? "e.g. Bank errand, back by 3" : "Anything your team should know"} style={{ minHeight: 48 }} maxLength={200} required={needsNote} />
      </label>
      <div className="text-[11px] text-muted">Your team sees that you are on a break, and you get a nudge when the time is up. Nothing else is tracked.</div>
      <div className="flex items-center justify-end gap-2 pt-1">
        <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="primary" loading={busy} disabled={!types}><Coffee size={14} /> Start break{chosen ? ` · ${chosen.name}` : ""}</Button>
      </div>
    </form>
  );
}

/* ------------------------------------------------------- absence modal */
/** "I can't come in today" — today only (future days are Leave). No approval; the manager and the
 *  department head are told at once. Enforced by `report_absence` (0088). */
export function AbsenceModal({ open, onClose, onSubmit, busy, current }: { open: boolean; onClose: () => void; onSubmit: (reason: AbsenceReason, note: string) => Promise<void>; busy: boolean; current?: TodayAbsence | null }) {
  return (
    <Modal open={open} onClose={onClose} title={<span className="inline-flex items-center gap-2"><UserX size={15} className="text-muted" /> {current ? "Change your absence reason" : "Can’t come in today"}</span>} width={480}>
      {open && <AbsenceForm onClose={onClose} onSubmit={onSubmit} busy={busy} current={current} />}
    </Modal>
  );
}

function AbsenceForm({ onClose, onSubmit, busy, current }: { onClose: () => void; onSubmit: (reason: AbsenceReason, note: string) => Promise<void>; busy: boolean; current?: TodayAbsence | null }) {
  const [reason, setReason] = React.useState<AbsenceReason>(current?.reason || "sick");
  const [note, setNote] = React.useState(current?.note || "");
  const needsNote = reason === "other";
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (needsNote && !note.trim()) return; onSubmit(reason, note); }} className="space-y-[var(--s3)]">
      <div>
        <div className="label">Why are you not coming in?</div>
        <div className="grid grid-cols-2 gap-2">
          {ABSENCE_REASONS.map((r) => (
            <button key={r.key} type="button" onClick={() => setReason(r.key)} aria-pressed={reason === r.key} className={cn("text-left rounded-[var(--radius-sm)] border p-2.5 transition-colors", reason === r.key ? "border-[var(--brand)] bg-[var(--info-bg)]" : "hover:border-[var(--line-strong)]")}>
              <div className="flex items-center gap-1.5 text-sm font-medium">{reason === r.key && <Check size={13} className="text-[var(--brand-2)]" />}{r.label}</div>
              <div className="text-[11px] text-muted mt-0.5 leading-snug">{r.hint}</div>
            </button>
          ))}
        </div>
      </div>
      <label className="block">
        <span className="label">Note {needsNote ? <span className="text-danger">(required for Other)</span> : <span className="text-muted font-normal">(optional)</span>}</span>
        <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Fever since last night, will update tomorrow" style={{ minHeight: 56 }} maxLength={300} required={needsNote} />
      </label>
      <div className="text-[11px] text-muted leading-snug">
        This marks <b>today only</b> as absent. Your manager and department head are told straight away. It does not use your leave balance — for future days, or to take it as paid leave, apply in Leave. If you come in after all, just clock in.
      </div>
      <div className="flex items-center justify-end gap-2 pt-1">
        <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="danger" loading={busy} disabled={needsNote && !note.trim()}><UserX size={14} /> {current ? "Update" : "Mark me absent today"}</Button>
      </div>
    </form>
  );
}

/** Today's reported absence, with Change and Undo. Shown in place of the usual clock buttons. */
function AbsenceState({ absence, busy, onChange, onUndo, onClockIn, compact }: { absence: TodayAbsence; busy: boolean; onChange: () => void; onUndo: () => void; onClockIn: () => void; compact?: boolean }) {
  return (
    <div className="space-y-2">
      <div className="rounded-[var(--radius-sm)] border tone-danger px-2.5 py-2 text-xs flex items-start gap-2">
        <UserX size={14} className="shrink-0 mt-0.5" />
        <span className="min-w-0">
          <span className="font-medium">You marked today as absent</span> · {absenceText(absence.reason, absence.note)}
          <span className="block opacity-80">Reported at {istTime(absence.reportedAt)}. Your manager has been told.</span>
        </span>
      </div>
      <div className={cn("flex items-center gap-2", compact ? "" : "flex-wrap")}>
        <Button size="sm" variant="secondary" onClick={onChange} disabled={busy} className={compact ? "flex-1" : undefined}>Change reason</Button>
        <Button size="sm" variant="ghost" onClick={onUndo} loading={busy} className={compact ? "flex-1" : undefined}><RotateCcw size={13} /> Undo</Button>
        <Button size="sm" variant="ghost" onClick={onClockIn} disabled={busy} className={compact ? "flex-1" : undefined} title="Clocking in replaces the absence"><LogIn size={13} /> Clock in</Button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------- leave-early modal */
/** "I have to leave" after clocking in. Clocks out now, records why, and — for a half day — raises a
 *  half-day leave request. Enforced by `leave_early` (0098). */
export function LeaveEarlyModal({ open, onClose, onSubmit, busy }: { open: boolean; onClose: () => void; onSubmit: (kind: EarlyKind, reason: EarlyReason, note: string) => Promise<void>; busy: boolean }) {
  return (
    <Modal open={open} onClose={onClose} title={<span className="inline-flex items-center gap-2"><LogOut size={15} className="text-muted" /> Leave early</span>} width={480}>
      {open && <LeaveEarlyForm onClose={onClose} onSubmit={onSubmit} busy={busy} />}
    </Modal>
  );
}

function LeaveEarlyForm({ onClose, onSubmit, busy }: { onClose: () => void; onSubmit: (kind: EarlyKind, reason: EarlyReason, note: string) => Promise<void>; busy: boolean }) {
  const [kind, setKind] = React.useState<EarlyKind>("short");
  const [reason, setReason] = React.useState<EarlyReason>("personal");
  const [note, setNote] = React.useState("");
  const needsNote = reason === "other";
  const KINDS: { key: EarlyKind; label: string; hint: string }[] = [
    { key: "short", label: "Short leave", hint: "Back tomorrow. No leave balance used; your manager is told." },
    { key: "half_day", label: "Half-day leave", hint: "Takes 0.5 day of leave. Your manager approves it." },
  ];
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (needsNote && !note.trim()) return; onSubmit(kind, reason, note); }} className="space-y-[var(--s3)]">
      <div className="text-xs text-muted leading-snug">You will be clocked out <b>right now</b>, and that time is recorded as when you left.</div>
      <div>
        <div className="label">What kind of leave?</div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {KINDS.map((k) => (
            <button key={k.key} type="button" onClick={() => setKind(k.key)} aria-pressed={kind === k.key} className={cn("text-left rounded-[var(--radius-sm)] border p-2.5 transition-colors", kind === k.key ? "border-[var(--brand)] bg-[var(--info-bg)]" : "hover:border-[var(--line-strong)]")}>
              <div className="flex items-center gap-1.5 text-sm font-medium">{kind === k.key && <Check size={13} className="text-[var(--brand-2)]" />}{k.label}</div>
              <div className="text-[11px] text-muted mt-0.5 leading-snug">{k.hint}</div>
            </button>
          ))}
        </div>
      </div>
      <div>
        <div className="label">Why are you leaving?</div>
        <div className="grid grid-cols-2 gap-2">
          {EARLY_REASONS.map((r) => (
            <button key={r.key} type="button" onClick={() => setReason(r.key)} aria-pressed={reason === r.key} className={cn("text-left rounded-[var(--radius-sm)] border p-2.5 transition-colors", reason === r.key ? "border-[var(--brand)] bg-[var(--info-bg)]" : "hover:border-[var(--line-strong)]")}>
              <div className="flex items-center gap-1.5 text-sm font-medium">{reason === r.key && <Check size={13} className="text-[var(--brand-2)]" />}{r.label}</div>
              <div className="text-[11px] text-muted mt-0.5 leading-snug">{r.hint}</div>
            </button>
          ))}
        </div>
      </div>
      <label className="block">
        <span className="label">Note {needsNote ? <span className="text-danger">(required for Other)</span> : <span className="text-muted font-normal">(optional)</span>}</span>
        <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Doctor appointment at 4, will pick up tasks tomorrow" style={{ minHeight: 56 }} maxLength={300} required={needsNote} />
      </label>
      <div className="flex items-center justify-end gap-2 pt-1">
        <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="primary" loading={busy} disabled={needsNote && !note.trim()}><LogOut size={14} /> {kind === "half_day" ? "Clock out & request half day" : "Clock out & leave"}</Button>
      </div>
    </form>
  );
}

/* -------------------------------------------------------- action buttons */
type ActKind = "clock_out" | "break_start" | "break_end";
/** `pending` is the action in flight: that button spins, the others wait. Clock out used to be only
 *  greyed out while saving, so nothing showed it was still working — and people closed the laptop. */
function ActionButtons({ snapshot, busy, pending, onClockIn, onAct, size = "sm", full }: { snapshot: ClockSnapshot; busy: boolean; pending?: ClockKind | null; onClockIn: () => void; onAct: (kind: ActKind) => void; size?: "xs" | "sm" | "md"; full?: boolean }) {
  const cls = full ? "flex-1" : undefined;
  const spin = (k: ClockKind) => busy && pending === k;
  const wait = (k: ClockKind) => busy && pending !== k;
  const clockOutLabel = spin("clock_out") ? <><Loader2 size={14} className="animate-spin" /> Saving…</> : <><LogOut size={14} /> Clock out</>;
  if (snapshot.phase === "out") return <Button size={size} variant="primary" onClick={onClockIn} loading={busy} className={cls}><LogIn size={14} /> Clock in</Button>;
  if (snapshot.phase === "done") return <Button size={size} variant="secondary" onClick={onClockIn} loading={busy} className={cls}><LogIn size={14} /> Clock in again</Button>;
  if (snapshot.phase === "break") {
    return (
      <>
        <Button size={size} variant="primary" onClick={() => onAct("break_end")} loading={spin("break_end")} disabled={wait("break_end")} className={cls}><Play size={14} /> Resume</Button>
        <Button size={size} variant="ghost" onClick={() => onAct("clock_out")} disabled={busy} aria-busy={spin("clock_out")} className={cls}>{clockOutLabel}</Button>
      </>
    );
  }
  return (
    <>
      <Button size={size} variant="secondary" onClick={() => onAct("break_start")} loading={spin("break_start")} disabled={wait("break_start")} className={cls}><Coffee size={14} /> Break</Button>
      <Button size={size} variant="danger" onClick={() => onAct("clock_out")} disabled={busy} aria-busy={spin("clock_out")} className={cls}>{clockOutLabel}</Button>
    </>
  );
}

/** A failed clock action stays on screen until dismissed — a toast vanishes in four seconds and is
 *  easy to miss at the end of the day. */
export function ClockFailure({ failure, busy, onRetry, onDismiss, className }: { failure: { message: string; retryable?: boolean } | null; busy: boolean; onRetry: () => void; onDismiss: () => void; className?: string }) {
  if (!failure) return null;
  return (
    <div role="alert" className={cn("rounded-[var(--radius-sm)] border border-[var(--danger)] tone-danger px-2.5 py-2 text-xs flex items-start gap-2", className)}>
      <AlertTriangle size={14} className="shrink-0 mt-0.5" />
      <span className="flex-1 min-w-0">{failure.message}</span>
      {failure.retryable && <Button size="xs" variant="secondary" onClick={onRetry} loading={busy}><RotateCcw size={12} /> Try again</Button>}
      <button type="button" onClick={onDismiss} className="shrink-0 opacity-70 hover:opacity-100" aria-label="Dismiss"><X size={14} /></button>
    </div>
  );
}

/** Shared controller: state + the modal + toasts. */
export function useClockController() {
  const clock = useClock();
  const toast = useToast();
  const [modal, setModal] = React.useState(false);
  const [breakModal, setBreakModal] = React.useState(false);
  const [pending, setPending] = React.useState<ClockKind | null>(null);
  const [failure, setFailure] = React.useState<{ message: string; retryable?: boolean; kind: ActKind } | null>(null);
  const [absenceModal, setAbsenceModal] = React.useState(false);
  const [earlyModal, setEarlyModal] = React.useState(false);

  async function clockIn(mode: ClockMode, note: string, share: boolean) {
    setPending("clock_in");
    const r = await clock.act({ kind: "clock_in", mode, note, shareLocation: share });
    if (r.error) return toast.push(r.error, "danger");
    setModal(false);
    toast.push(`Clocked in at ${istTime(r.savedAt)} · ${MODE_LABEL[mode]}${share ? " · location shared once" : ""}`, "success");
  }
  async function act(kind: ActKind) {
    if (kind === "break_start") { setBreakModal(true); return; }
    setFailure(null);
    setPending(kind);
    const r = await clock.act({ kind });
    if (r.error) { setFailure({ message: r.error, retryable: r.retryable, kind }); return toast.push(r.error, "danger"); }
    toast.push(kind === "clock_out" ? `Clocked out at ${istTime(r.savedAt)} — saved. Have a good evening` : `Back at ${istTime(r.savedAt)}`, kind === "clock_out" ? "success" : "success");
  }
  async function startBreak(type: string, note: string) {
    setPending("break_start");
    const r = await clock.act({ kind: "break_start", breakType: type, note });
    if (r.error) return toast.push(r.error, "danger");
    setBreakModal(false);
    toast.push(r.breakMaxMinutes ? `Break started · up to ${r.breakMaxMinutes} min` : "Break started", "success");
    if (r.coverageWarning) toast.push("Heads up: nobody else is marked available in your department right now — your lead has been told so they can cover.", "info");
  }
  async function markAbsent(reason: AbsenceReason, note: string) {
    const r = await clock.reportAbsence(reason, note);
    if (r.error) return toast.push(r.error, "danger");
    setAbsenceModal(false);
    toast.push(r.updated ? "Reason updated" : r.notified ? `Marked absent for today — ${r.notified === 1 ? "your manager has" : "your manager and department head have"} been told. Get well soon.` : "Marked absent for today", "success");
  }
  async function undoAbsent() {
    const r = await clock.cancelAbsence();
    if (r.error) return toast.push(r.error, "danger");
    toast.push("Absence taken back — your manager has been told", "success");
  }
  async function leaveEarly(kind: EarlyKind, reason: EarlyReason, note: string) {
    const r = await clock.leaveEarly(kind, reason, note);
    if (r.error) return toast.push(r.error, "danger");
    setEarlyModal(false);
    toast.push(kind === "half_day" ? `Clocked out at ${istTime(r.leftAt)} — half-day request sent to your manager` : `Clocked out at ${istTime(r.leftAt)} — your manager has been told`, "success");
  }
  const retry = () => { if (failure) act(failure.kind); };
  const dismiss = () => setFailure(null);
  return { ...clock, modal, setModal, breakModal, setBreakModal, absenceModal, setAbsenceModal, earlyModal, setEarlyModal, leaveEarly, markAbsent, undoAbsent, clockIn, act, startBreak, pending, failure, retry, dismiss };
}

/* ------------------------------------------------------------ top bar */
/** Compact pill for the app top bar; opens a small popover with today's state and the primary action. */
export function ClockWidget({ className }: { className?: string }) {
  const c = useClockController();
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onKey); };
  }, [open]);

  const s = c.snapshot;
  const dot = !s ? "var(--line-strong)" : s.phase === "in" ? "var(--success)" : s.phase === "break" ? "var(--warn)" : s.phase === "done" ? "var(--fg-muted)" : "var(--line-strong)";
  const absent = !!c.absence && s?.phase === "out";
  const short = !s ? "…" : absent ? "Absent" : s.phase === "in" || s.phase === "break" ? fmtMinutes(s.minutes) : s.phase === "done" ? "Out" : "Clock in";

  return (
    <div ref={ref} className={cn("relative inline-flex", className)}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={cn("h-9 px-2.5 rounded-[var(--radius-sm)] border bg-[var(--bg)] inline-flex items-center gap-2 text-sm hover:border-[var(--line-strong)] transition-colors", open && "border-[var(--line-strong)]")}
        title={absent ? "Marked absent today" : s ? phaseLabel(s) : "Attendance"}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <span className="relative inline-flex w-2 h-2 rounded-full" style={{ background: absent ? "var(--danger)" : dot }}>{s?.phase === "in" && <span className="absolute inset-0 rounded-full animate-ping opacity-60" style={{ background: dot }} />}</span>
        <Clock size={14} className="text-muted" />
        <span className="num hidden min-[400px]:inline">{short}</span>
      </button>
      {open && (
        /* On a phone the pill is not at the right edge of the screen, so a 320px panel anchored to its
           right edge ran off the LEFT of the viewport. Below `sm` it is pinned to the viewport under the
           top bar instead; from `sm` up it is anchored to the pill exactly as before. */
        <div className="fixed left-3 right-3 top-[calc(var(--topbar-h)+4px)] sm:absolute sm:left-auto sm:right-0 sm:top-full sm:mt-1 z-50 card p-[var(--s3)] anim-pop sm:w-[min(92vw,320px)]" style={{ boxShadow: "var(--shadow-lg)" }} role="dialog" aria-label="Attendance">
          {!s ? (
            <div className="space-y-2"><Skeleton className="h-5 w-2/3" /><Skeleton className="h-8" /></div>
          ) : (
            <>
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-sm font-medium truncate">{absent ? "Absent today" : phaseLabel(s)}</div>
                  <div className="text-[11px] text-muted">{s.phase === "out" ? "Today" : `${fmtMinutes(s.minutes)} worked${s.breakMinutes >= 1 ? ` · ${fmtMinutes(s.breakMinutes)} break` : ""}${s.mode ? ` · ${MODE_LABEL[s.mode]}` : ""}`}</div>
                </div>
                <Pill tone={absent ? "tone-danger" : phaseTone(s)}>{absent ? "Absent" : s.phase === "in" ? "In" : s.phase === "break" ? "Break" : s.phase === "done" ? "Out" : "—"}</Pill>
              </div>
              {absent && c.absence ? (
                <div className="mt-3">
                  <AbsenceState absence={c.absence} busy={c.busy} compact onChange={() => { setOpen(false); c.setAbsenceModal(true); }} onUndo={c.undoAbsent} onClockIn={() => { setOpen(false); c.setModal(true); }} />
                </div>
              ) : (
                <>
                  <div className="flex items-center gap-2 mt-3">
                    <ActionButtons snapshot={s} busy={c.busy} pending={c.pending} onClockIn={() => { setOpen(false); c.setModal(true); }} onAct={(k) => c.act(k)} full />
                  </div>
                  {(s.phase === "in" || s.phase === "break") && (
                    <button type="button" onClick={() => { setOpen(false); c.setEarlyModal(true); }} className="mt-2 inline-flex items-center gap-1.5 text-xs text-muted hover:text-[var(--fg)]"><LogOut size={12} /> Have to leave early?</button>
                  )}
                  {s.phase === "out" && (
                    <button type="button" onClick={() => { setOpen(false); c.setAbsenceModal(true); }} className="mt-2 inline-flex items-center gap-1.5 text-xs text-muted hover:text-[var(--fg)]"><UserX size={12} /> Can’t come in today?</button>
                  )}
                </>
              )}
              <ClockFailure failure={c.failure} busy={c.busy} onRetry={c.retry} onDismiss={c.dismiss} className="mt-2" />
              <TransparencyNote className="mt-2.5" />
              <Link href="/attendance" onClick={() => setOpen(false)} className="mt-2 flex items-center justify-between text-xs text-muted hover:text-[var(--fg)]">My attendance <ChevronRight size={13} /></Link>
            </>
          )}
        </div>
      )}
      <ClockInModal open={c.modal} onClose={() => c.setModal(false)} onSubmit={c.clockIn} busy={c.busy} defaultMode={s?.mode} />
      <BreakModal open={c.breakModal} onClose={() => c.setBreakModal(false)} onSubmit={c.startBreak} busy={c.busy} />
      <AbsenceModal open={c.absenceModal} onClose={() => c.setAbsenceModal(false)} onSubmit={c.markAbsent} busy={c.busy} current={c.absence} />
      <LeaveEarlyModal open={c.earlyModal} onClose={() => c.setEarlyModal(false)} onSubmit={c.leaveEarly} busy={c.busy} />
    </div>
  );
}

/* ---------------------------------------------------------------- card */
/** Bigger card for the Home page and the attendance page. */
export function ClockCard({ className }: { className?: string }) {
  const c = useClockController();
  const s = c.snapshot;
  const [details, setDetails] = React.useState(false);
  const pathname = usePathname();
  const absent = !!c.absence && s?.phase === "out";
  return (
    <Card className={className}>
      <CardHeader title={<span className="inline-flex items-center gap-2"><Clock size={15} className="text-muted" /> Attendance today</span>} subtitle={absent ? "Marked absent" : s ? phaseLabel(s) : "Loading…"} action={s && <Pill tone={absent ? "tone-danger" : phaseTone(s)} size="lg">{absent ? "Absent" : s.phase === "in" ? "Clocked in" : s.phase === "break" ? "On break" : s.phase === "done" ? "Clocked out" : "Not in yet"}</Pill>} />
      <div className="px-[var(--s4)] pb-[var(--s4)]">
        {!s ? (
          <div className="space-y-2"><Skeleton className="h-10 w-1/2" /><Skeleton className="h-9" /></div>
        ) : (
          <>
            <div className="flex items-end gap-[var(--s4)] flex-wrap">
              <div>
                <div className="eyebrow">Hours so far</div>
                <div className="text-[1.618rem] font-semibold num leading-tight">{fmtMinutes(s.minutes)}</div>
              </div>
              <div className="flex items-center gap-[var(--s3)] text-xs text-muted flex-wrap">
                <span>In <span className="num text-[var(--fg)]">{istTime(s.firstIn)}</span></span>
                <span>Out <span className="num text-[var(--fg)]">{istTime(s.lastOut)}</span></span>
                {s.breakMinutes >= 1 && <span>Break <span className="num text-[var(--fg)]">{fmtMinutes(s.breakMinutes)}</span></span>}
                {s.mode && <Pill tone="tone-neutral">{MODE_LABEL[s.mode]}</Pill>}
              </div>
            </div>
            {absent && c.absence && (
              <div className="mt-[var(--s3)]">
                <AbsenceState absence={c.absence} busy={c.busy} onChange={() => c.setAbsenceModal(true)} onUndo={c.undoAbsent} onClockIn={() => c.setModal(true)} />
              </div>
            )}
            <div className="flex items-center gap-2 mt-[var(--s3)] flex-wrap">
              {!absent && <ActionButtons snapshot={s} busy={c.busy} pending={c.pending} onClockIn={() => c.setModal(true)} onAct={(k) => c.act(k)} size="md" />}
              {!absent && (s.phase === "in" || s.phase === "break") && (
                <Button size="md" variant="ghost" onClick={() => c.setEarlyModal(true)} disabled={c.busy}><LogOut size={14} /> Leave early</Button>
              )}
              {!absent && s.phase === "out" && (
                <Button size="md" variant="danger" onClick={() => c.setAbsenceModal(true)} disabled={c.busy}><UserX size={14} /> Can’t come in today</Button>
              )}
              {/* Was a link to /attendance — which, on the attendance page itself, went nowhere. It now
                  opens today's full record wherever the card is shown. */}
              <button type="button" onClick={() => setDetails(true)} className="btn btn-ghost ml-auto text-xs">Details <ChevronRight size={13} /></button>
            </div>
            <ClockFailure failure={c.failure} busy={c.busy} onRetry={c.retry} onDismiss={c.dismiss} className="mt-[var(--s3)]" />
            {s.events.length > 0 && (
              <div className="mt-[var(--s3)] flex flex-wrap gap-1.5">
                {s.events.map((e) => (
                  <span key={e.id} className="pill tone-neutral num" title={e.note || undefined}>
                    {e.kind === "clock_in" ? <LogIn size={10} /> : e.kind === "clock_out" ? <LogOut size={10} /> : e.kind === "break_start" ? <Coffee size={10} /> : <Play size={10} />}
                    {istTime(e.occurred_at)}
                    {e.location ? <MapPin size={10} className="text-muted" /> : null}
                  </span>
                ))}
              </div>
            )}
            <TransparencyNote className="mt-[var(--s3)]" />
          </>
        )}
      </div>
      <ClockInModal open={c.modal} onClose={() => c.setModal(false)} onSubmit={c.clockIn} busy={c.busy} defaultMode={s?.mode} />
      <BreakModal open={c.breakModal} onClose={() => c.setBreakModal(false)} onSubmit={c.startBreak} busy={c.busy} />
      <AbsenceModal open={c.absenceModal} onClose={() => c.setAbsenceModal(false)} onSubmit={c.markAbsent} busy={c.busy} current={c.absence} />
      <LeaveEarlyModal open={c.earlyModal} onClose={() => c.setEarlyModal(false)} onSubmit={c.leaveEarly} busy={c.busy} />
      <Modal open={details && !!s} onClose={() => setDetails(false)} title={<span className="inline-flex items-center gap-2"><Clock size={15} className="text-muted" /> Today&apos;s attendance</span>} width={480}>
        {s && (
          <div className="p-[var(--s4)] space-y-[var(--s3)] text-sm">
            <div className="flex items-center gap-2 flex-wrap">
              <Pill tone={phaseTone(s)} size="lg">{s.phase === "in" ? "Clocked in" : s.phase === "break" ? "On break" : s.phase === "done" ? "Clocked out" : "Not in yet"}</Pill>
              {s.mode && <Pill tone="tone-neutral">{MODE_LABEL[s.mode]}</Pill>}
            </div>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5">
              <dt className="text-muted">First in</dt><dd className="num">{istTime(s.firstIn)}</dd>
              <dt className="text-muted">Last out</dt><dd className="num">{s.lastOut ? istTime(s.lastOut) : s.phase === "out" ? "—" : "Still in"}</dd>
              <dt className="text-muted">Worked</dt><dd className="num">{fmtMinutes(s.minutes)}</dd>
              <dt className="text-muted">Breaks</dt><dd className="num">{fmtMinutes(s.breakMinutes)}</dd>
            </dl>
            <div>
              <div className="label">Timeline</div>
              {s.events.length === 0 ? (
                <div className="text-xs text-muted">Nothing recorded yet today.</div>
              ) : (
                <ul className="divide-y rounded-[var(--radius-sm)] border">
                  {s.events.map((e) => (
                    <li key={e.id} className="flex items-center gap-2 px-2.5 py-1.5">
                      {e.kind === "clock_in" ? <LogIn size={13} className="text-muted shrink-0" /> : e.kind === "clock_out" ? <LogOut size={13} className="text-muted shrink-0" /> : e.kind === "break_start" ? <Coffee size={13} className="text-muted shrink-0" /> : <Play size={13} className="text-muted shrink-0" />}
                      <span className="flex-1 min-w-0 truncate">{EVENT_LABEL[e.kind] || e.kind}{e.note ? <span className="text-muted"> · {e.note}</span> : null}</span>
                      {e.location ? <MapPin size={12} className="text-muted shrink-0" aria-label="Location shared" /> : null}
                      <span className="num text-xs shrink-0">{istTime(e.occurred_at)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <TransparencyNote />
            {pathname !== "/attendance" && (
              <Link href="/attendance" onClick={() => setDetails(false)} className="btn btn-secondary btn-sm">Open my attendance <ChevronRight size={13} /></Link>
            )}
          </div>
        )}
      </Modal>
    </Card>
  );
}

const EVENT_LABEL: Record<string, string> = { clock_in: "Clocked in", clock_out: "Clocked out", break_start: "Break started", break_end: "Back from break" };
