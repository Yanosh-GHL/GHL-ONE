"use client";

import * as React from "react";
import { createClient } from "@/lib/supabase/client";
import { useSession } from "@/components/providers/SessionProvider";
import { deriveClock, istDay, istDayRange, type AbsenceReason, type EarlyKind, type EarlyReason, type AttendanceEvent, type ClockKind, type ClockMode, type ClockSnapshot } from "./attendanceUtils";
import { announceDataChange } from "@/components/providers/LiveDataProvider";

export type ClockActionInput = { kind: ClockKind; mode?: ClockMode; note?: string; shareLocation?: boolean; /** `break_types.key` for `break_start` (defaults to tea) */ breakType?: string };
export type ClockActionResult = {
  error?: string;
  /** The request may not have reached the server (offline, timeout) — offer Try again. Retrying is safe: the database refuses a second clock-out. */
  retryable?: boolean;
  /** When the database recorded the action — read back from the saved row, never assumed. */
  savedAt?: string;
  /** true when nobody else is marked available in the department (the on-duty lead was told) */
  coverageWarning?: boolean;
  breakMaxMinutes?: number | null;
};

const NETWORK_RE = /failed to fetch|network|took too long|timeout|load failed|aborted/i;

/**
 * Today's attendance for the signed-in person: loads events, keeps the "hours so far" ticking each minute and
 * stays in sync across tabs through Realtime on `attendance_events` (filtered to my rows — never anyone else's).
 * Location is only captured when the person explicitly asks for it on a specific check-in.
 */
export function useClock() {
  const { profile } = useSession();
  const [events, setEvents] = React.useState<AttendanceEvent[] | null>(null);
  const [now, setNow] = React.useState(() => Date.now());
  const [busy, setBusy] = React.useState(false);
  const ownActionUntil = React.useRef(0);

  const [absence, setAbsence] = React.useState<TodayAbsence | null>(null);

  const reload = React.useCallback(async (): Promise<AttendanceEvent[] | null> => {
    // Always "today" as of now, so a tab left open since yesterday catches up on the next read.
    const day = istDay();
    const { from, to } = istDayRange(day);
    const supabase = createClient();
    const [{ data, error }, dayRow] = await Promise.all([
      supabase.from("attendance_events").select("*").eq("user_id", profile.id).gte("occurred_at", from).lte("occurred_at", to).order("occurred_at"),
      // A self-reported absence (0088) lives on the day row, not in the events.
      supabase.from("attendance_days").select("status,absence_reason,absence_note,absence_reported_at").eq("user_id", profile.id).eq("day", day).maybeSingle(),
    ]);
    if (error) return null;
    const d = dayRow.data;
    setAbsence(d && d.status === "absent" && d.absence_reported_at ? { reason: d.absence_reason as AbsenceReason, note: d.absence_note, reportedAt: d.absence_reported_at } : null);
    setEvents(data || []);
    return data || [];
  }, [profile.id]);

  // Closing the tab while a clock action is in flight is how a clock-out goes missing. The request
  // is sent with keepalive (supabase/proxy.ts), and the browser also asks before leaving.
  React.useEffect(() => {
    if (!busy) return;
    const onLeave = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", onLeave);
    return () => window.removeEventListener("beforeunload", onLeave);
  }, [busy]);

  React.useEffect(() => {
    let alive = true;
    const first = setTimeout(() => { reload().then((d) => { if (alive && d === null) setEvents([]); }).catch(() => alive && setEvents([])); }, 0);
    const supabase = createClient();
    const ch = supabase
      .channel(`clock-${profile.id}-${Math.random().toString(36).slice(2, 8)}`)
      // Our own clock action already reloads; skip the echo of that same insert (see act()).
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "attendance_events", filter: `user_id=eq.${profile.id}` }, () => { if (Date.now() > ownActionUntil.current) reload(); })
      // An absence reported (or taken back) in another tab, or a manager's correction of today.
      .on("postgres_changes", { event: "*", schema: "public", table: "attendance_days", filter: `user_id=eq.${profile.id}` }, () => { if (Date.now() > ownActionUntil.current) reload(); })
      .subscribe();
    const tick = setInterval(() => setNow(Date.now()), 60_000);
    const onVis = () => { if (document.visibilityState === "visible") { setNow(Date.now()); reload(); } };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      alive = false;
      clearTimeout(first);
      supabase.removeChannel(ch);
      clearInterval(tick);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [profile.id, reload]);

  const snapshot: ClockSnapshot | null = React.useMemo(() => (events ? deriveClock(events, now) : null), [events, now]);

  const act = React.useCallback(async (input: ClockActionInput): Promise<ClockActionResult> => {
    setBusy(true);
    // A clock action reloads the day itself below; the realtime INSERT it causes would load it a
    // second time. Ignore that echo for a few seconds (a later change still arrives, and the
    // visibility re-read covers anything that slips through).
    ownActionUntil.current = Date.now() + 4000;
    try {
      let location: { lat: number; lng: number; accuracy: number } | null = null;
      if (input.kind === "clock_in" && input.shareLocation && typeof navigator !== "undefined" && navigator.geolocation) {
        location = await new Promise((resolve) => {
          navigator.geolocation.getCurrentPosition(
            (pos) => resolve({ lat: Number(pos.coords.latitude.toFixed(5)), lng: Number(pos.coords.longitude.toFixed(5)), accuracy: Math.round(pos.coords.accuracy) }),
            () => resolve(null),
            { enableHighAccuracy: false, timeout: 8000, maximumAge: 60_000 }
          );
        });
      }
      const { data, error } = await createClient().rpc("clock", {
        p_kind: input.kind,
        p_mode: input.mode || snapshot?.mode || "office",
        p_note: input.note?.trim() || undefined,
        p_location: location || undefined,
        p_source: "web",
        p_break_type: input.kind === "break_start" ? input.breakType || undefined : undefined,
      });
      setNow(Date.now());
      if (error) {
        const msg = error.message || "";
        if (NETWORK_RE.test(msg)) {
          return { error: `Could not reach the server, so this may not be saved. Check your connection and press Try again — trying twice is safe.`, retryable: true };
        }
        // The page and the database disagree (a tab left open since yesterday, a click in another
        // tab): re-read so the buttons show the real state, then say what the database said.
        await reload();
        if (/^Already clocked out/i.test(msg)) return { error: `${msg}. Nothing else to do.` };
        if (/^Not clocked in/i.test(msg)) return { error: "You are not clocked in today. The page was showing an older state and has been refreshed." };
        return { error: msg };
      }
      const r = data && typeof data === "object" && !Array.isArray(data) ? (data as { id?: string; at?: string; coverage_warning?: boolean; break_max_minutes?: number | null }) : {};
      // Write first, then show it: confirm the row is really there before saying so.
      const fresh = await reload();
      announceDataChange("attendance_events");
      const saved = fresh?.find((e) => e.id === r.id);
      if (fresh && r.id && !saved) {
        return { error: "The server accepted this but it did not show up when read back. Refresh the page to check before trying again." };
      }
      return { savedAt: saved?.occurred_at || r.at, coverageWarning: !!r.coverage_warning, breakMaxMinutes: r.break_max_minutes ?? null };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { error: NETWORK_RE.test(msg) ? "Could not reach the server, so this may not be saved. Check your connection and press Try again — trying twice is safe." : msg, retryable: NETWORK_RE.test(msg) };
    } finally {
      setBusy(false);
    }
  }, [reload, snapshot]);

  /** Mark today absent (or change the reason). No approval: the manager and department head are told. */
  const reportAbsence = React.useCallback(async (reason: AbsenceReason, note: string): Promise<{ error?: string; notified?: number; updated?: boolean }> => {
    setBusy(true);
    try {
      const { data, error } = await createClient().rpc("report_absence", { p_reason: reason, p_note: note.trim() || undefined });
      if (error) { await reload(); return { error: NETWORK_RE.test(error.message || "") ? "Could not reach the server, so this was not saved. Check your connection and try again." : error.message }; }
      await reload();
      announceDataChange("attendance_days");
      const r = (data || {}) as { notified?: number; updated?: boolean };
      return { notified: r.notified ?? 0, updated: !!r.updated };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    } finally {
      setBusy(false);
    }
  }, [reload]);

  /** Take back today's absence report — only while nobody has clocked in. */
  const cancelAbsence = React.useCallback(async (): Promise<{ error?: string }> => {
    setBusy(true);
    try {
      const { error } = await createClient().rpc("cancel_absence");
      await reload();
      if (error) return { error: error.message };
      announceDataChange("attendance_days");
      return {};
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    } finally {
      setBusy(false);
    }
  }, [reload]);

  /** Leave early: clocks out now with a reason; a half-day also raises a half-day leave request (0098). */
  const leaveEarly = React.useCallback(async (kind: EarlyKind, reason: EarlyReason, note: string): Promise<{ error?: string; leftAt?: string; kind?: EarlyKind }> => {
    setBusy(true);
    try {
      const { data, error } = await createClient().rpc("leave_early", { p_kind: kind, p_reason: reason, p_note: note.trim() || undefined });
      await reload();
      if (error) return { error: NETWORK_RE.test(error.message || "") ? "Could not reach the server, so this was not saved. Check your connection and try again." : error.message };
      announceDataChange("attendance_days");
      const r = (data || {}) as { left_at?: string };
      return { leftAt: r.left_at, kind };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    } finally {
      setBusy(false);
    }
  }, [reload]);

  return { snapshot, absence, loading: events === null, busy, act, reload, now, reportAbsence, cancelAbsence, leaveEarly };
}

export type TodayAbsence = { reason: AbsenceReason; note: string | null; reportedAt: string };
