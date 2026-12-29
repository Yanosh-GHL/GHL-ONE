"use client";

import * as React from "react";
import Link from "next/link";
import { AlertTriangle, Check, ChevronLeft, ChevronRight, Clock, Contrast, GraduationCap, House, LogOut, MapPin, PartyPopper, Plane, ShieldCheck, TreePalm, UserX, X, type LucideIcon } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Card, CardHeader, EmptyState, Pill, Skeleton, Stat, useToast } from "@/components/ui";
import { cn } from "@/lib/utils";
import { useSession } from "@/components/providers/SessionProvider";
import { WhatIsRecorded } from "@/components/people/PrivacyCenter";
import { ClockCard } from "./ClockWidget";
import { MyExceptions } from "./MyExceptions";
import { UpcomingHolidays } from "@/components/leave/HolidaysTab";
import { onAttendanceChange } from "./attendanceLive";
import { onData } from "@/components/providers/LiveDataProvider";
import { useMyShift } from "./useWorkingDays";
import { EARLY_REASON_LABEL, ATT_STATUS_COLOR, ATT_STATUS_LABEL, ATT_STATUS_TONE, MODE_LABEL, absenceText, addDays, CHECKOUT_EVIDENCE_TEXT, dayLabel, fmtHours, fmtMinutes, isoWeekday, istDay, istTime, monthBounds, type AttendanceDay } from "./attendanceUtils";

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/*
  Colour alone could not tell Late from Remote from Half day at a glance (and not at all for anyone
  who does not see those colours apart), so every status also carries its own glyph — on the calendar
  cell and in the legend.
*/
type PermRow = { id: string; day: string; start_time: string; end_time: string; duration_minutes: number; reason: string; status: string; decided_by: string | null; decided_at: string | null; decision_note: string | null; created_at: string };
const ATT_STATUS_ICON: Record<string, LucideIcon> = {
  present: Check, late: Clock, remote: House, wfh: House, field: MapPin, travel: Plane, training: GraduationCap,
  half_day: Contrast, leave: TreePalm, absent: X, holiday: PartyPopper,
};
const LEGEND = ["present", "late", "remote", "field", "half_day", "leave", "holiday", "weekend", "absent"];

type DayException = { day: string; kind: string; detail: string; minutes: number };

const clockMins = (t: string) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };

/** Where a permission sits on the person's shift: the shift start is the cell's left edge, its end the right. */
function permBand(p: PermRow, shift: { start: string; end: string }) {
  const from = clockMins(shift.start);
  let to = clockMins(shift.end);
  if (to <= from) to += 1440; // a shift that ends the next morning
  const pct = (t: string) => {
    let v = clockMins(t);
    if (v < from && to > 1440) v += 1440;
    return Math.min(100, Math.max(0, ((v - from) / (to - from)) * 100));
  };
  const width = Math.max(pct(p.end_time) - pct(p.start_time), 8); // still visible for a very short one
  return { left: Math.min(pct(p.start_time), 100 - width), width };
}

/** The hour marks along a shift: 10, 11, 12, 1 … 7, each with its place from the left (0–100). */
function shiftHours(shift: { start: string; end: string }) {
  const from = clockMins(shift.start);
  let to = clockMins(shift.end);
  if (to <= from) to += 1440;
  const marks: { label: number; pct: number }[] = [];
  for (let v = Math.ceil(from / 60) * 60; v <= to; v += 60) marks.push({ label: (v / 60) % 12 || 12, pct: ((v - from) / (to - from)) * 100 });
  return marks;
}

/** "14:00:00" → "2:00 PM" */
function time12(t: string) {
  const [h, m] = t.split(":").map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`;
}

/** "27 Dec, 5:10 PM" in IST */
const stamp = (iso: string) => new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(iso));

const PERM_STATUS: Record<string, { label: string; tone: string; by: string }> = {
  approved: { label: "Approved", tone: "tone-success", by: "Approved by" },
  pending: { label: "Pending", tone: "tone-warn", by: "Waiting for" },
  rejected: { label: "Declined", tone: "tone-danger", by: "Declined by" },
};

/** "12–2 pm", "11:30 am–1 pm" */
function permRange(p: PermRow) {
  const part = (t: string) => {
    const [h, m] = t.split(":").map(Number);
    return { time: `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""}`, half: h >= 12 ? "pm" : "am" };
  };
  const a = part(p.start_time);
  const b = part(p.end_time);
  return `${a.time}${a.half === b.half ? "" : ` ${a.half}`}–${b.time} ${b.half}`;
}

function avgTime(days: AttendanceDay[]) {
  const ins = days.filter((d) => d.first_in).map((d) => {
    const [h, m] = istTime(d.first_in).split(":").map(Number);
    return h * 60 + m;
  });
  if (!ins.length) return "—";
  const avg = Math.round(ins.reduce((a, b) => a + b, 0) / ins.length);
  return `${String(Math.floor(avg / 60)).padStart(2, "0")}:${String(avg % 60).padStart(2, "0")}`;
}

export function MyAttendance({ initialDays, initialMonth }: { initialDays: AttendanceDay[]; initialMonth: string }) {
  const toast = useToast();
  const { profile, people } = useSession();
  const myShift = useMyShift();
  const workDays = myShift?.days ?? null;
  /** A day off by the person's own shift — not "Saturday or Sunday". Until the shift loads, nothing is shaded. */
  const isDayOff = (day: string) => !!workDays && !workDays.includes(isoWeekday(day));
  const today = istDay();
  /* The wall clock in IST, ticking each minute — read after mount only (never during render on the
     server), so today can turn Absent the moment the shift ends and the date rolls over at midnight
     without a refresh. */
  const [nowHm, setNowHm] = React.useState<string | null>(null);
  React.useEffect(() => {
    const tick = () => setNowHm(istTime(new Date()));
    const first = setTimeout(tick, 0);
    const t = setInterval(tick, 60_000);
    return () => { clearTimeout(first); clearInterval(t); };
  }, []);
  const [month, setMonth] = React.useState(initialMonth); // YYYY-MM
  const [selected, setSelected] = React.useState<string | null>(null);

  const [y, m] = month.split("-").map(Number);
  const bounds = React.useMemo(() => monthBounds(y, m - 1), [y, m]);

  /*
    The calendar loads the month that is on screen, always — including the current one. It used to
    show the server's snapshot for the current month and never ask again, so leaving for another month
    and coming back kept that month's data, and a clock-in, an automatic close or an HR correction only
    appeared after a hard refresh. The server rows paint the first frame; every answer is keyed by month,
    so a slow reply for one month can never fill another. `version` bumps on any change to this person's
    attendance (realtime) and when the tab comes back into view, which re-reads the visible month.
  */
  const [loaded, setLoaded] = React.useState<{ month: string; rows: AttendanceDay[] }>({ month: initialMonth, rows: initialDays });
  const [version, setVersion] = React.useState(0);
  const days = loaded.month === month ? loaded.rows : null;

  React.useEffect(() => {
    let alive = true;
    createClient().rpc("my_attendance", { p_from: bounds.from, p_to: bounds.to }).then(({ data, error }) => {
      if (!alive) return;
      if (error) { toast.push(error.message, "danger"); setLoaded((prev) => (prev.month === month ? prev : { month, rows: [] })); return; }
      setLoaded({ month, rows: (data || []) as AttendanceDay[] });
    });
    return () => { alive = false; };
  }, [month, bounds.from, bounds.to, version, toast]);

  React.useEffect(() => onAttendanceChange(profile.id, () => setVersion((v) => v + 1)), [profile.id]);
  React.useEffect(() => onData(["leaves"], (change) => {
    if (change && change.event !== "local") {
      const row = change.row || change.old;
      if (row && row.user_id && row.user_id !== profile.id) return;
    }
    setVersion((v) => v + 1);
  }), [profile.id]);

  /*
    The selected day's exceptions, so the detail can say HOW late ("Late (1h 14m)") and whether an early
    leave applies, instead of printing "Late" twice — once as the status and once as the flag. Same
    `my_attendance_exceptions` the My exceptions card reads, for one day.
  */
  const [dayEx, setDayEx] = React.useState<{ day: string; rows: DayException[] } | null>(null);
  React.useEffect(() => {
    if (!selected) return;
    let alive = true;
    createClient().rpc("my_attendance_exceptions", { p_from: selected, p_to: selected }).then(({ data }) => {
      if (alive) setDayEx({ day: selected, rows: (data || []) as DayException[] });
    });
    return () => { alive = false; };
  }, [selected, version]);

  /*
    Days with no attendance row. The database decides which of them are absences —
    attendance_exceptions(): a working day of the person's own shift, before today, no clock-in, no
    approved leave, after their account existed — so the calendar shows that answer instead of a rule of
    its own, and every company's shifts apply. Approved leave is not stored as an attendance row either,
    so it is read from the person's own leaves. Nothing is written: this is a view.
  */
  const [inferred, setInferred] = React.useState<{ key: string; absent: string[]; leave: Record<string, string> } | null>(null);
  React.useEffect(() => {
    let alive = true;
    const supabase = createClient();
    const upTo = addDays(today, -1) < bounds.to ? addDays(today, -1) : bounds.to;
    Promise.all([
      upTo >= bounds.from ? supabase.rpc("my_attendance_exceptions", { p_from: bounds.from, p_to: upTo }) : Promise.resolve({ data: [] as DayException[] }),
      supabase.from("leaves").select("starts_on,ends_on,kind").eq("user_id", profile.id).eq("status", "approved").lte("starts_on", bounds.to).gte("ends_on", bounds.from),
    ]).then(([ex, lv]) => {
      if (!alive) return;
      const absent = ((ex.data || []) as DayException[]).filter((r) => r.kind === "absent" && !r.detail.startsWith("Reported absent")).map((r) => r.day);
      const leave: Record<string, string> = {};
      for (const l of lv.data || []) for (let d = l.starts_on < bounds.from ? bounds.from : l.starts_on; d <= l.ends_on && d <= bounds.to; d = addDays(d, 1)) leave[d] = l.kind;
      setInferred({ key: `${month}|${today}|${version}`, absent, leave });
    }).catch(() => { /* the calendar still shows every recorded day */ });
    return () => { alive = false; };
  }, [month, bounds.from, bounds.to, today, version, profile.id]);
  // Keep the last answer on screen while a newer one loads, but never another month's.
  const inf = inferred && inferred.key.startsWith(`${month}|`) ? inferred : null;

  /*
    Company holidays in this month (0104). A day with no attendance row reads Week off, then Holiday,
    then On leave, then Absent — the same order the database uses for the team board, the exceptions
    and the pay summary. Nothing is written for a holiday; this is the same list the database asks.
  */
  const [holidayRows, setHolidayRows] = React.useState<{ month: string; byDay: Record<string, string> } | null>(null);
  const [holidayTick, setHolidayTick] = React.useState(0);
  React.useEffect(() => onData(["company_holidays"], () => setHolidayTick((v) => v + 1)), []);
  const [permRows, setPermRows] = React.useState<{ month: string; byDay: Record<string, PermRow[]> } | null>(null);
  const [permTick, setPermTick] = React.useState(0);
  React.useEffect(() => onData(["hourly_permissions"], () => setPermTick((v) => v + 1)), []);
  /* Hours that changed on a date (0109): the bar on an earlier day keeps the hours of that day. */
  const [schedules, setSchedules] = React.useState<{ effective_from: string; start_time: string; end_time: string }[]>([]);
  React.useEffect(() => {
    let alive = true;
    createClient().from("work_schedules").select("effective_from,start_time,end_time").eq("user_id", profile.id).order("effective_from", { ascending: false }).then(({ data }) => {
      if (alive) setSchedules(data || []);
    });
    return () => { alive = false; };
  }, [profile.id, version]);
  const shiftOn = (day: string) => {
    const s = schedules.find((x) => x.effective_from <= day);
    return s ? { start: s.start_time.slice(0, 5), end: s.end_time.slice(0, 5) } : myShift;
  };
  React.useEffect(() => {
    let alive = true;
    createClient()
      .from("hourly_permissions")
      .select("id,day,start_time,end_time,duration_minutes,reason,status,decided_by,decided_at,decision_note,created_at")
      .eq("user_id", profile.id)
      .in("status", ["approved", "pending", "rejected"]) // a withdrawn request is not shown
      .gte("day", bounds.from)
      .lte("day", bounds.to)
      .order("start_time")
      .then(({ data }) => {
        if (!alive) return;
        const byDay: Record<string, PermRow[]> = {};
        for (const r of (data || []) as PermRow[]) {
          if (!byDay[r.day]) byDay[r.day] = [];
          byDay[r.day].push(r);
        }
        setPermRows({ month, byDay });
      });
    return () => { alive = false; };
  }, [month, bounds.from, bounds.to, profile.id, version, permTick]);
  const requestsOf = (day: string): PermRow[] => (permRows && permRows.month === month ? permRows.byDay[day] || [] : []);
  /** Approved only: what the calendar marks. Day details also lists pending and declined requests. */
  const permsOf = (day: string) => requestsOf(day).filter((p) => p.status === "approved");
  const permUsedMins = permRows && permRows.month === month ? Object.values(permRows.byDay).flat().filter((p) => p.status === "approved").reduce((a, p) => a + p.duration_minutes, 0) : 0;
  const [permAllowance, setPermAllowance] = React.useState<number | null>(null);
  React.useEffect(() => {
    let alive = true;
    createClient().rpc("attendance_settings").then(({ data }) => {
      const v = Number((data as { permission_max_minutes_month?: number } | null)?.permission_max_minutes_month);
      if (alive && Number.isFinite(v)) setPermAllowance(v);
    });
    return () => { alive = false; };
  }, []);
  React.useEffect(() => {
    let alive = true;
    createClient().from("company_holidays").select("day,name").gte("day", bounds.from).lte("day", bounds.to).then(({ data }) => {
      if (!alive) return;
      setHolidayRows({ month, byDay: Object.fromEntries((data || []).map((h) => [h.day, h.name])) });
    });
    return () => { alive = false; };
  }, [month, bounds.from, bounds.to, version, holidayTick]);
  const holidayOf = (day: string): string | undefined => (holidayRows && holidayRows.month === month ? holidayRows.byDay[day] : undefined);
  const absentSet = React.useMemo(() => new Set(inf?.absent || []), [inf]);
  const joinedDay = profile.created_at ? istDay(profile.created_at) : null;

  /** The status a day shows: the recorded one if there is a row; otherwise approved leave, an absence. */
  const statusOf = (day: string, row: AttendanceDay | undefined): { status: string; inferred: boolean } | null => {
    if (row) return { status: row.status, inferred: false };
    if (!workDays || !workDays.includes(isoWeekday(day))) return null;          // day off: never absent
    if (holidayOf(day)) return { status: "holiday", inferred: true };           // company closed: never absent, never leave
    if (inf?.leave[day]) return { status: "leave", inferred: true };
    if (day < today && absentSet.has(day)) return { status: "absent", inferred: true };
    // Today becomes an absence once the person's shift has ended with no clock-in.
    if (day === today && myShift && nowHm && nowHm >= myShift.end && inf && (!joinedDay || joinedDay < today)) return { status: "absent", inferred: true };
    return null;
  };

  const byDay = React.useMemo(() => new Map((days || []).map((d) => [d.day, d])), [days]);
  const worked = (days || []).filter((d) => !["leave", "absent"].includes(d.status));
  const late = (days || []).filter((d) => d.late).length;
  const totalMin = worked.reduce((a, d) => a + (d.minutes_worked || 0), 0);
  const overtimeMin = (days || []).reduce((a, d) => a + (d.overtime_minutes || 0), 0);
  const missing = (days || []).filter((d) => d.missing_checkout && d.day !== today).length;
  const monthDays = Array.from({ length: bounds.days }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`);
  const shown = monthDays.map((day) => statusOf(day, byDay.get(day))?.status);
  const leaveDays = shown.filter((st) => st === "leave").length;
  const absentDays = shown.filter((st) => st === "absent").length;
  const holidayDays = monthDays.filter((day) => !!holidayOf(day) && !byDay.has(day) && !!workDays?.includes(isoWeekday(day))).length;
  const awayDays = (days || []).filter((d) => ["remote", "wfh", "field", "travel"].includes(d.status) || ["remote", "field", "client_visit", "travel"].includes(d.mode || "")).length;

  function shift(n: number) {
    const d = new Date(Date.UTC(y, m - 1 + n, 1));
    setMonth(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
    setSelected(null);
  }
  const monthLabel = new Intl.DateTimeFormat("en-IN", { timeZone: "UTC", month: "long", year: "numeric" }).format(new Date(Date.UTC(y, m - 1, 1)));
  const lead = isoWeekday(bounds.from) - 1;
  const cells: (string | null)[] = [...Array(lead).fill(null), ...Array.from({ length: bounds.days }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`)];
  while (cells.length % 7) cells.push(null);
  const list = (days || []).slice().sort((a, b) => b.day.localeCompare(a.day));
  const sel = selected ? byDay.get(selected) : undefined;
  const selEx = dayEx && dayEx.day === selected ? dayEx.rows : null;
  const lateEx = selEx?.find((r) => r.kind === "late");
  const earlyEx = selEx?.find((r) => r.kind === "early_leave");
  const isLate = !!sel && (sel.late || sel.status === "late");

  /*
    The day detail sits beside the calendar on a wide screen and below it on a phone. Bring it into view
    when a date is picked and it is not already visible — `block: "nearest"` scrolls the least amount that
    works, so a panel already half in view is not yanked to the middle of the screen.
  */
  /*
    Picking a date always opens that date's Day details — never a toggle, and never a scroll that leaves
    another card (My exceptions) filling the screen. On a phone the card renders directly under the
    calendar; on a wide screen it heads the right column. Whichever copy is visible is scrolled so its
    top is in view (`block: "start"`, offset by the topbar via scroll-mt). `pick` bumps on every click so
    tapping the already-selected date brings the card back into view too.
  */
  const detailRefMobile = React.useRef<HTMLDivElement>(null);
  const detailRefWide = React.useRef<HTMLDivElement>(null);
  const exceptionRef = React.useRef<HTMLDivElement>(null);
  const [pick, setPick] = React.useState(0);
  /*
    An exception date (late, early leave, missing check-out, short day, long break, absence — the same list
    My exceptions shows) scrolls to My exceptions; any other date scrolls to Day details. The target is
    centred in the viewport (`block: "center"`), smoothly, on phones and wide screens alike.
  */
  const [exDays, setExDays] = React.useState<Set<string>>(() => new Set());
  const onExceptions = React.useCallback((d: string[]) => setExDays(new Set(d)), []);
  const target = React.useRef<"exception" | "details">("details");
  const openDay = (day: string) => {
    const row = byDay.get(day);
    const isException = exDays.has(day) || statusOf(day, row)?.status === "absent" || !!row?.late || row?.status === "late" || (!!row?.missing_checkout && day !== today);
    target.current = isException ? "exception" : "details";
    setSelected(day);
    setPick((n) => n + 1);
  };
  React.useEffect(() => {
    if (!selected || !pick) return;
    const el = target.current === "exception"
      ? exceptionRef.current
      : [detailRefMobile.current, detailRefWide.current].find((e) => e && e.offsetParent !== null);
    if (!el) return;
    // After the selection renders, so the layout the scroll measures is the final one.
    const id = requestAnimationFrame(() => {
      const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      el.scrollIntoView({ behavior: still ? "auto" : "smooth", block: "center" });
    });
    return () => cancelAnimationFrame(id);
  }, [selected, pick]);

  const dayDetails = (
    <Card>
      <CardHeader
        title={<span className="inline-flex flex-col"><span className="eyebrow">Day details</span><span>{selected ? dayLabel(selected, { weekday: "long", day: "numeric", month: "long" }) : "Select a day"}</span></span>}
        subtitle={selected ? undefined : "Tap a date on the calendar"}
        action={selected ? <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={() => setSelected(null)} aria-label="Close day details"><X size={14} /></button> : undefined}
      />
      <div className="px-[var(--s4)] pb-[var(--s4)] text-sm">
        {!selected ? (
          <div className="text-muted text-xs">Each day shows exactly what was recorded: first in, last out, break time and the resulting status. Corrections made by a manager are marked and carry a note.</div>
        ) : !sel ? (
          (() => {
            const st = statusOf(selected, undefined);
            if (st?.status === "absent") return (
              <div className="space-y-2">
                <Pill tone={ATT_STATUS_TONE.absent} size="lg">{ATT_STATUS_LABEL.absent}</Pill>
                <div className="text-muted">No clock-in was recorded on this working day{selected === today && myShift ? `, and your shift ended at ${myShift.end}` : ""}. If you worked, request a correction from the Corrections tab.</div>
              </div>
            );
            if (st?.status === "holiday") return (
              <div className="space-y-2">
                <Pill tone={ATT_STATUS_TONE.holiday} size="lg">{ATT_STATUS_LABEL.holiday}</Pill>
                <div className="text-muted"><b className="text-[var(--fg)]">{holidayOf(selected)}</b> — a company holiday. Nobody is expected in, you are not marked absent, and it does not use your leave. If you work anyway, clock in as usual and the day is recorded as worked.</div>
              </div>
            );
            if (st?.status === "leave") return (
              <div className="space-y-2">
                <Pill tone={ATT_STATUS_TONE.leave} size="lg">{ATT_STATUS_LABEL.leave}</Pill>
                <div className="text-muted">Approved leave{inf?.leave[selected] ? ` · ${inf.leave[selected].replace(/_/g, " ")}` : ""}.</div>
              </div>
            );
            return <div className="text-muted">{selected > today ? "In the future." : isDayOff(selected) ? `Week off — not one of your working days.${holidayOf(selected) ? ` (${holidayOf(selected)} also falls on this day.)` : ""}` : selected === today ? `Not clocked in yet${myShift ? ` — this day counts as absent if there is no clock-in by ${myShift.end}` : ""}.` : "No clock-in recorded. If you worked that day, request a correction from the Corrections tab."}</div>;
          })()
        ) : (
          <div className="space-y-2">
            {/* One status, stated once, with the reason in brackets. "Late" used to appear twice —
                as the day's status and again as the late flag. */}
            <div className="flex items-center gap-2 flex-wrap">
              {sel.status !== "late" && <Pill tone={ATT_STATUS_TONE[sel.status] || "tone-neutral"} size="lg">{ATT_STATUS_LABEL[sel.status] || sel.status}</Pill>}
              {isLate && <Pill tone="tone-warn" size={sel.status === "late" ? "lg" : undefined}>Late{lateEx?.minutes ? ` (${fmtMinutes(lateEx.minutes)} late)` : ""}</Pill>}
              {earlyEx && <Pill tone="tone-orange">Early leave{earlyEx.minutes ? ` (${fmtMinutes(earlyEx.minutes)} early)` : ""}</Pill>}
              {sel.mode && <Pill tone="tone-neutral">{MODE_LABEL[sel.mode] || sel.mode}</Pill>}
            </div>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-sm">
              <dt className="text-muted">First in</dt><dd className="num">{istTime(sel.first_in)}</dd>
              <dt className="text-muted">Last out</dt><dd className="num">{sel.last_out ? istTime(sel.last_out) : sel.day === today ? "Still in" : "Missing"}</dd>
              <dt className="text-muted">Worked</dt><dd className="num">{fmtMinutes(sel.minutes_worked)}</dd>
              <dt className="text-muted">Breaks</dt><dd className="num">{fmtMinutes(sel.minutes_break)}</dd>
              {sel.overtime_minutes > 0 && <><dt className="text-muted">Overtime</dt><dd className="num">{fmtMinutes(sel.overtime_minutes)}</dd></>}
            </dl>
            {sel.missing_checkout && sel.day !== today && <div className="flex items-start gap-2 text-xs rounded-[var(--radius-sm)] p-2 tone-warn"><AlertTriangle size={13} className="shrink-0 mt-0.5" /> {sel.checkout_evidence ? `No clock-out was recorded, so the day was closed automatically at ${istTime(sel.last_out)} — ${CHECKOUT_EVIDENCE_TEXT[sel.checkout_evidence] || "an estimate"}.` : "No clock-out was recorded. Hours are counted up to the last event only."} Request a correction if this is wrong.</div>}
            {sel.status === "absent" && sel.absence_reported_at && (
              <div className="flex items-start gap-2 text-xs rounded-[var(--radius-sm)] p-2 tone-danger"><UserX size={13} className="shrink-0 mt-0.5" /><span>You reported this day absent at {istTime(sel.absence_reported_at)} · {absenceText(sel.absence_reason, sel.absence_note)}. It did not use your leave balance.</span></div>
            )}
            {sel.early_reported_at && (
              <div className={cn("flex items-start gap-2 text-xs rounded-[var(--radius-sm)] p-2", sel.early_decision === "declined" ? "tone-danger" : sel.early_decision === "pending" ? "tone-warn" : "tone-info")}>
                <LogOut size={13} className="shrink-0 mt-0.5" />
                <span>
                  Left early at {istTime(sel.last_out)} · {sel.early_kind === "half_day" ? "half-day leave" : "short leave"} · {EARLY_REASON_LABEL[sel.early_reason || ""] || sel.early_reason}{sel.early_note ? ` — ${sel.early_note}` : ""}
                  {sel.early_decision === "pending" && ". Half-day request is waiting for your manager."}
                  {sel.early_decision === "approved" && ". Half-day approved."}
                  {sel.early_decision === "declined" && ". Half-day request was declined — talk to your manager or request a correction."}
                  {sel.early_decision === "noted" && ". Your manager was told; no leave balance used."}
                </span>
              </div>
            )}
            {holidayOf(sel.day) && <div className="flex items-start gap-2 text-xs rounded-[var(--radius-sm)] p-2 tone-holiday"><PartyPopper size={13} className="shrink-0 mt-0.5" /><span>{holidayOf(sel.day)} was a company holiday{sel.status === "absent" ? " — this day is never counted as unpaid." : " — you worked, so it is recorded as worked."}</span></div>}
            {sel.corrected_by && <div className="text-xs rounded-[var(--radius-sm)] p-2 tone-info"><ShieldCheck size={12} className="inline mr-1" /> Corrected by a manager{sel.correction_note ? `: ${sel.correction_note}` : "."}</div>}
          </div>
        )}
        {selected && requestsOf(selected).map((p) => {
          const st = PERM_STATUS[p.status] || PERM_STATUS.pending;
          const by = p.decided_by ? people.find((x) => x.id === p.decided_by)?.full_name : p.status === "pending" ? "your manager" : null;
          return (
            <div key={p.id} className="mt-3 rounded-[var(--radius-sm)] border p-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-medium" style={{ color: "var(--permission)" }}><Clock size={13} aria-hidden /> Permission</span>
                <Pill tone={st.tone}>{st.label}</Pill>
              </div>
              <div className="num font-medium">{time12(p.start_time)} – {time12(p.end_time)} · {fmtMinutes(p.duration_minutes)}</div>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                <dt className="text-muted">Reason</dt><dd className="break-words">{p.reason}</dd>
                {by && <><dt className="text-muted">{st.by}</dt><dd>{by}{p.decided_at ? ` · ${stamp(p.decided_at)}` : ""}</dd></>}
                {p.decision_note && <><dt className="text-muted">Note</dt><dd className="break-words">{p.decision_note}</dd></>}
                <dt className="text-muted">Requested</dt><dd>{stamp(p.created_at)}</dd>
                <dt className="text-muted">This month</dt><dd className="num">{fmtMinutes(permUsedMins)}{permAllowance != null ? ` of ${fmtMinutes(permAllowance)}` : ""} used</dd>
              </dl>
            </div>
          );
        })}
      </div>
    </Card>
  );

  /*
    Layout: left column = clock card → the month in numbers → calendar → (phone: day details) → recorded
    days; right column = my exceptions → day details (wide screens) → "Something not right?" → "What is
    recorded about me". Related things sit together so picking a date never sends you back up the page to read the answer.
  */
  return (
    <div className="space-y-[var(--s3)]">
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_360px] gap-[var(--s3)] items-start">
        <div className="space-y-[var(--s3)] min-w-0">
          <ClockCard className="min-w-0" />
          {/* Two rows from sm up: four cards on a 12-column grid (3 each), then three wider ones (4 each),
              so both rows end flush. They sit under the clock card, beside the exceptions list,
              so that column has no empty space below the clock card. On a phone it is pairs, with the
              seventh card spanning the row. */}
          <div className="grid grid-cols-2 sm:grid-cols-12 gap-[var(--s2)] sm:[&>*:nth-child(-n+4)]:col-span-3 sm:[&>*:nth-child(n+5)]:col-span-4 max-sm:[&>*:last-child]:col-span-2">
            <Stat label="Days worked" value={days ? worked.length : "…"} sub={monthLabel} />
            <Stat label="Hours" value={days ? fmtHours(totalMin) : "…"} sub={worked.length ? `avg ${fmtHours(totalMin / worked.length)}h / day${overtimeMin ? ` · ${fmtMinutes(overtimeMin)} overtime` : ""}` : "—"} />
            <Stat label="Late arrivals" value={days ? late : "…"} tone={late ? "text-warn" : undefined} sub="after grace period" />
            <Stat label="Average in-time" value={days ? avgTime(worked) : "…"} sub={missing ? `${missing} missing checkout${missing === 1 ? "" : "s"}` : "IST"} tone={missing ? "text-warn" : undefined} />
            <Stat label="On leave" value={days ? leaveDays : "…"} sub={`day${leaveDays === 1 ? "" : "s"} this month`} />
            <Stat label="Absent" value={days ? absentDays : "…"} tone={absentDays ? "text-danger" : undefined} sub={`day${absentDays === 1 ? "" : "s"} this month${holidayDays ? ` · ${holidayDays} holiday${holidayDays === 1 ? "" : "s"} not counted` : ""}`} />
            <Stat label="Remote / field" value={days ? awayDays : "…"} sub="away from the office" />
          </div>

          <Card>
            <CardHeader
              title={monthLabel}
              subtitle="Tap a day for details"
              action={
                <span className="inline-flex items-center gap-1">
                  <button className="btn btn-ghost btn-sm btn-icon" onClick={() => shift(-1)} aria-label="Previous month"><ChevronLeft size={15} /></button>
                  <button className="btn btn-ghost btn-sm" onClick={() => { setMonth(today.slice(0, 7)); setSelected(null); }}>Today</button>
                  <button className="btn btn-ghost btn-sm btn-icon" onClick={() => shift(1)} disabled={month >= today.slice(0, 7)} aria-label="Next month"><ChevronRight size={15} /></button>
                </span>
              }
            />
            <div className="px-[var(--s3)] pb-[var(--s3)]">
              <div className="grid grid-cols-7 gap-1 text-center text-[11px] text-muted mb-1">{WEEKDAYS.map((w) => <div key={w}>{w}</div>)}</div>
              {!days ? (
                <Skeleton className="h-48" />
              ) : (
                <div className="grid grid-cols-7 gap-1">
                  {cells.map((day, i) => {
                    if (!day) return <div key={`e${i}`} />;
                    const d = byDay.get(day);
                    const weekend = isDayOff(day);
                    const future = day > today;
                    const st = statusOf(day, d);
                    const color = st ? ATT_STATUS_COLOR[st.status] || "var(--line-strong)" : undefined;
                    const Icon = st ? ATT_STATUS_ICON[st.status] : undefined;
                    const dayPerms = permsOf(day);
                    const permText = dayPerms.map((p) => `permission ${permRange(p)}`).join(", ");
                    const inferredTitle = !d && st ? (st.status === "holiday" ? `${dayLabel(day)} · Company holiday — ${holidayOf(day)}` : st.status === "leave" ? `${dayLabel(day)} · On leave (approved)` : `${dayLabel(day)} · Absent — no clock-in on a working day`) : null;
                    const label: { text: string; color?: string } | null =
                      d?.missing_checkout && day !== today ? { text: "Missing Check-out", color: "var(--warn)" }
                      : st?.status === "holiday" ? { text: "Holiday", color }
                      : st?.status === "absent" ? { text: "Absent", color }
                      : st?.status === "leave" ? { text: "On Leave", color }
                      : st?.status === "late" || (d?.late && d.status !== "late") ? { text: "Late", color: "var(--late)" }
                      : st?.status === "remote" || st?.status === "wfh" ? { text: "Remote", color }
                      : st?.status === "half_day" ? { text: "Half Day", color }
                      : st?.status === "field" || st?.status === "travel" || st?.status === "training" ? { text: "Field", color }
                      : dayPerms.length ? { text: "Permission", color: "var(--permission)" }
                      : weekend && !d && !holidayOf(day) ? { text: "Week Off" }
                      : null;
                    return (
                      <button
                        key={day}
                        type="button"
                        onClick={() => openDay(day)}
                        aria-pressed={selected === day}
                        className={cn("@container relative overflow-hidden aspect-square min-h-[34px] rounded-[var(--radius-sm)] border text-xs num flex flex-col items-center justify-center gap-0.5 transition-transform hover:scale-[1.04]", day === today && "ring-2 ring-[var(--brand-2)]", selected === day && "border-[var(--fg)]", future && "opacity-40", weekend && !d && "sunken text-muted")}
                        style={color ? { background: `color-mix(in oklab, ${color} ${st?.status === "absent" ? 22 : 30}%, var(--bg-elev))`, borderColor: color } : undefined}
                        title={[inferredTitle ? inferredTitle : d ? `${dayLabel(day)} · ${ATT_STATUS_LABEL[d.status] || d.status}${d.absence_reason ? ` (${absenceText(d.absence_reason, d.absence_note)})` : ""}${d.late && d.status !== "late" ? " · late" : ""} · ${fmtMinutes(d.minutes_worked)}` : dayLabel(day), permText].filter(Boolean).join(" · ")}
                        aria-label={[d ? `${dayLabel(day)}, ${ATT_STATUS_LABEL[d.status] || d.status}${d.late && d.status !== "late" ? ", late" : ""}` : st ? `${dayLabel(day)}, ${ATT_STATUS_LABEL[st.status]}` : dayLabel(day), permText].filter(Boolean).join(" · ")}
                      >
                        <span>{Number(day.slice(-2))}</span>
                        {label && <span className="text-[9px] sm:text-[10px] font-medium leading-tight tracking-tight max-w-full px-1 truncate" style={label.color ? { color: label.color } : undefined}>{label.text}</span>}
                        {/* The bar is the person's shift, left to right; the filled part is when the permission is. */}
                        {myShift && dayPerms.length > 0 && (
                          /* Hour numbers only where the cell is wide enough to read them. */
                          <span aria-hidden className="absolute inset-x-1.5 bottom-[19px] hidden h-2 text-[7px] leading-none text-muted @[88px]:block">
                            {shiftHours(shiftOn(day) ?? myShift).map((h) => <span key={h.pct} className="absolute" style={{ left: `${h.pct}%`, transform: `translateX(-${h.pct}%)` }}>{h.label}</span>)}
                          </span>
                        )}
                        {myShift && dayPerms.length > 0 && (
                          <span aria-hidden className="absolute inset-x-1.5 bottom-3 h-1.5 rounded-full overflow-hidden bg-[var(--line)]">
                            {dayPerms.map((p) => {
                              const band = permBand(p, shiftOn(day) ?? myShift);
                              return <span key={p.id} className="absolute inset-y-0 rounded-full" style={{ left: `${band.left}%`, width: `${band.width}%`, background: "var(--permission)" }} />;
                            })}
                          </span>
                        )}
                        {Icon && <Icon size={9} strokeWidth={2.5} className="absolute bottom-0.5 left-0.5" style={{ color }} aria-hidden />}
                        {d?.late && d.status !== "late" && <Clock size={9} strokeWidth={2.5} className="absolute top-0.5 right-0.5" style={{ color: "var(--late)" }} aria-hidden />}
                        {d?.missing_checkout && day !== today && <AlertTriangle size={9} className="absolute bottom-0.5 right-0.5 text-warn" aria-hidden />}
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="flex flex-wrap gap-x-3 gap-y-1 mt-3 text-[11px] text-muted">
                {LEGEND.map((s) => {
                  const Icon = ATT_STATUS_ICON[s];
                  return (
                    <span key={s} className="inline-flex items-center gap-1">
                      <span className="w-4 h-4 rounded-sm border inline-flex items-center justify-center" style={{ background: `color-mix(in oklab, ${ATT_STATUS_COLOR[s]} 30%, var(--bg-elev))`, borderColor: ATT_STATUS_COLOR[s] }}>
                        {Icon && <Icon size={10} strokeWidth={2.5} style={{ color: ATT_STATUS_COLOR[s] }} aria-hidden />}
                      </span>
                      {ATT_STATUS_LABEL[s]}
                    </span>
                  );
                })}
                <span className="inline-flex items-center gap-1"><AlertTriangle size={11} className="text-warn" aria-hidden /> Missing check-out</span>
                <span className="inline-flex items-center gap-1"><span aria-hidden className="w-4 h-1.5 rounded-full" style={{ background: "var(--permission)" }} /> Permission (placed by time)</span>
              </div>
            </div>
          </Card>

          {/* Phone: Day details directly under the calendar, so a tap lands on it. */}
          <div ref={detailRefMobile} className="lg:hidden min-w-0 scroll-mt-[calc(var(--topbar-h)+12px)]">{dayDetails}</div>

          <Card>
            <CardHeader title="Days" subtitle={days ? `${list.length} recorded day${list.length === 1 ? "" : "s"} · only days with a clock-in, leave or correction appear` : undefined} />
            {!days ? (
              <div className="px-[var(--s4)] pb-[var(--s4)] space-y-2"><Skeleton className="h-8" /><Skeleton className="h-8" /></div>
            ) : list.length === 0 ? (
              <EmptyState title="Nothing recorded this month" hint="Clock in from the top bar and your day will appear here." className="py-[var(--s4)]" />
            ) : (
              <div className="divide-y border-t">
                {list.map((d) => (
                  <button key={d.day} type="button" onClick={() => openDay(d.day)} className={cn("w-full text-left flex items-center gap-3 px-[var(--s4)] py-2 row-hover", selected === d.day && "bg-[var(--neutral-bg)]")}>
                    <div className="w-[88px] shrink-0"><div className="text-sm num">{dayLabel(d.day, { day: "numeric", month: "short" })}</div><div className="text-[11px] text-muted">{dayLabel(d.day, { weekday: "long" })}</div></div>
                    <Pill tone={ATT_STATUS_TONE[d.status] || "tone-neutral"} title={d.absence_reason ? absenceText(d.absence_reason, d.absence_note) : undefined}>{ATT_STATUS_LABEL[d.status] || d.status}{d.absence_reason ? ` · ${absenceText(d.absence_reason, null)}` : ""}</Pill>
                    <span className="text-xs num text-muted hidden sm:inline">{istTime(d.first_in)} → {d.last_out ? istTime(d.last_out) : d.day === today ? "…" : "—"}</span>
                    <span className="text-xs num ml-auto">{fmtMinutes(d.minutes_worked)}{d.overtime_minutes ? <span className="text-info"> +{fmtMinutes(d.overtime_minutes)}</span> : null}</span>
                    {d.mode && <Pill tone="tone-neutral" className="hidden sm:inline-flex">{MODE_LABEL[d.mode] || d.mode}</Pill>}
                    {d.missing_checkout && d.day !== today && <AlertTriangle size={13} className="text-warn" />}
                    {d.corrected_by && <ShieldCheck size={13} className="text-info" />}
                  </button>
                ))}
              </div>
            )}
          </Card>
        </div>

        {/* Right column, top to bottom: my exceptions, Day details (wide screens only — on a phone it
            sits under the calendar), then "Something not right?". The two columns stack independently,
            so the right-hand cards stay together with no gap whatever the height of the calendar side. */}
        <div className="space-y-[var(--s3)] min-w-0">
          <div ref={exceptionRef} className="min-w-0 scroll-mt-[calc(var(--topbar-h)+12px)]">
            <MyExceptions from={bounds.from} to={bounds.to > today ? today : bounds.to} version={version} onLoaded={onExceptions} />
          </div>
          {/* Wrapper rather than a ref on Card: Card is a shared primitive and is not typed to take one. */}
          <div ref={detailRefWide} className="hidden lg:block min-w-0 scroll-mt-[calc(var(--topbar-h)+12px)]">{dayDetails}</div>
          <Card className="min-w-0">
            <CardHeader title="Something not right?" subtitle="Every fix is a tracked request you can follow" />
            <div className="px-[var(--s4)] pb-[var(--s4)] space-y-2 text-sm">
              <Link href="/attendance?tab=corrections" className="flex items-center justify-between gap-2 rounded-[var(--radius-sm)] border px-3 py-2 row-hover">Request a correction <ChevronRight size={14} className="text-muted" /></Link>
              <Link href="/leave" className="flex items-center justify-between gap-2 rounded-[var(--radius-sm)] border px-3 py-2 row-hover">Apply for leave <ChevronRight size={14} className="text-muted" /></Link>
            </div>
          </Card>
          {/* Beside the Days list: the fourth card of the right column, so it uses the space next to
              the lower half of the calendar side instead of a row of its own under everything. */}
          <Card className="min-w-0">
            <CardHeader title={<span className="inline-flex items-center gap-2"><ShieldCheck size={15} className="text-muted" /> What is recorded about me</span>} subtitle="Plain language, no surprises" />
            <div className="px-[var(--s4)] pb-[var(--s4)]">
              <WhatIsRecorded compact />
              <div className="text-[11px] text-muted mt-3 flex items-start gap-1.5"><MapPin size={12} className="shrink-0 mt-0.5" /> Location is stored only on check-ins where you ticked “share my location”, and appears as a pin on that event.</div>
              <Link href={`/people/${profile.id}#privacy`} className="btn btn-secondary btn-sm mt-3">Open my Privacy Center</Link>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
          <UpcomingHolidays />
