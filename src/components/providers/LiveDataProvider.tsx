"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import type { RealtimePostgresChangesPayload } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/client";

/*
  The app's live-sync layer: keep what is on screen current without a refresh.

  Most screens are server components (or client components fed by them), so the whole page shows
  the database as it was when the page was built. Some screens subscribed to the tables they show;
  most did not, so a task assigned, an approval decided, a leave applied for or an attendance
  correction made by someone else only appeared after Ctrl + Shift + R.

  One realtime channel per browser tab listens to the tables that pages display. Supabase Realtime
  applies RLS, so a person only hears about rows they are allowed to read. A change then:
    1. is passed to client listeners (`onData`), for components that load their own data; and
    2. schedules a background `router.refresh()`: the server re-renders the current page and React
       merges the result in place. Client state, open dialogs, scroll and half-typed forms are kept.
       Lists a component keeps in state follow through `useServerState`.

  Refreshes are debounced, so a burst of changes (a bulk action, a cron) costs one refresh. They are
  deferred while the tab is hidden: a hidden tab only marks itself out of date and refreshes when it
  comes back. Returning to the tab after a while, coming back online, or a realtime channel that
  cannot connect (some networks block the WebSocket) also refreshes, the last on a slow poll.

  Tables deliberately NOT listened to here, because they change constantly and already have their own
  realtime handling: notifications, messages, receipts and the Live tables (bell, toaster, chat, calls);
  channel_members (last_read_at moves every time anyone reads a chat); boards and live_docs (saved
  about every second while someone edits); and profiles (the last-seen heartbeat, every two minutes
  for everybody). Listening to any of these would refresh every open page all day.
*/

export const REFRESH_TABLES = [
  "tasks", "projects", "approvals", "leaves", "help_requests", "requests",
  "attendance_events", "attendance_days", "meetings", "announcements", "decisions", "delegations",
  "handoffs", "commitments", "workflow_steps", "access_requests", "asset_requests", "policies",
  "broadcasts", "incidents", "service_status", "channels", "memberships",
  "follow_ups", "callbacks", "conversations", "ideas", "company_holidays", "hourly_permissions",
] as const;

export type DataChange = { table: string; event: string; row: Record<string, unknown> | null; old: Record<string, unknown> | null };
type Listener = (change: DataChange | null) => void;

const listeners = new Set<{ tables: Set<string> | null; fn: Listener }>();
let scheduleLocalRefresh: (() => void) | null = null;

function emit(change: DataChange | null) {
  for (const l of listeners) {
    if (change && l.tables && !l.tables.has(change.table)) continue;
    try { l.fn(change); } catch { /* one listener must not stop the others */ }
  }
}

/**
 * Listen for changes the viewer is allowed to see. `null` is passed when the tab resumes after
 * being hidden or offline, meaning "something may have changed, re-read". Returns an unsubscribe.
 */
export function onData(tables: readonly string[] | null, fn: Listener): () => void {
  const entry = { tables: tables ? new Set(tables) : null, fn };
  listeners.add(entry);
  return () => { listeners.delete(entry); };
}

/** Tell the live layer this tab changed something itself (an optimistic write, an RPC). */
export function announceDataChange(table: string) {
  emit({ table, event: "local", row: null, old: null });
  scheduleLocalRefresh?.();
}

const REFRESH_DEBOUNCE_MS = 400;
const RESUME_AFTER_MS = 30_000;
const FALLBACK_POLL_MS = 60_000;

export function LiveDataProvider({ userId }: { userId: string }) {
  const router = useRouter();

  React.useEffect(() => {
    const sb = createClient();
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let dirty = false;
    let hiddenAt = 0;
    let connected = false;
    let poll: ReturnType<typeof setInterval> | null = null;
    let channel: ReturnType<typeof sb.channel> | null = null;

    const refreshNow = () => {
      timer = null;
      if (!alive) return;
      if (document.visibilityState !== "visible") { dirty = true; return; }
      dirty = false;
      React.startTransition(() => { router.refresh(); });
    };
    const schedule = () => {
      if (document.visibilityState !== "visible") { dirty = true; return; }
      if (timer) clearTimeout(timer);
      timer = setTimeout(refreshNow, REFRESH_DEBOUNCE_MS);
    };
    scheduleLocalRefresh = schedule;

    const onChange = (table: string) => (p: RealtimePostgresChangesPayload<Record<string, unknown>>) => {
      const row = p.new && Object.keys(p.new).length ? (p.new as Record<string, unknown>) : null;
      const old = p.old && Object.keys(p.old).length ? (p.old as Record<string, unknown>) : null;
      emit({ table, event: p.eventType, row, old });
      schedule();
    };

    const startPoll = () => {
      if (poll) return;
      poll = setInterval(() => { if (!connected && document.visibilityState === "visible") { emit(null); refreshNow(); } }, FALLBACK_POLL_MS);
    };

    const { data: { subscription: authSub } } = sb.auth.onAuthStateChange((_event, session) => {
      if (session?.access_token) sb.realtime.setAuth(session.access_token);
    });

    (async () => {
      // RLS on realtime is evaluated with the token present when the channel joins.
      const { data } = await sb.auth.getSession();
      if (!alive) return;
      if (data.session?.access_token) sb.realtime.setAuth(data.session.access_token);
      let ch = sb.channel(`data-sync:${userId}:${Math.random().toString(36).slice(2, 8)}`);
      for (const t of REFRESH_TABLES) ch = ch.on("postgres_changes", { event: "*", schema: "public", table: t }, onChange(t));
      channel = ch.subscribe((status) => {
        connected = status === "SUBSCRIBED";
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") startPoll();
      });
      // If it has not connected in 15 s (blocked WebSocket), fall back to polling.
      setTimeout(() => { if (alive && !connected) startPoll(); }, 15_000);
    })();

    const onVisibility = () => {
      if (document.visibilityState === "hidden") { hiddenAt = Date.now(); return; }
      const away = hiddenAt ? Date.now() - hiddenAt : 0;
      hiddenAt = 0;
      if (dirty || away > RESUME_AFTER_MS) { emit(null); refreshNow(); }
    };
    const onOnline = () => { emit(null); refreshNow(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);

    return () => {
      alive = false;
      if (scheduleLocalRefresh === schedule) scheduleLocalRefresh = null;
      if (timer) clearTimeout(timer);
      if (poll) clearInterval(poll);
      authSub.unsubscribe();
      if (channel) sb.removeChannel(channel);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
    };
  }, [router, userId]);

  return null;
}
