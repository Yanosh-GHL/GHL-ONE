"use client";

import { onData } from "@/components/providers/LiveDataProvider";

/**
 * Call `fn` when this person's attendance may have changed: a clock event or a day row written for
 * them (their own clock action, the nightly close, an HR correction), or the tab resuming after being
 * hidden or offline. Debounced, so a clock-out (event + day row) is one reload. Returns an unsubscribe.
 */
export function onAttendanceChange(userId: string, fn: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const off = onData(["attendance_events", "attendance_days"], (change) => {
    if (change && change.event !== "local") {
      const row = change.row || change.old;
      if (row && row.user_id && row.user_id !== userId) return;
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; fn(); }, 300);
  });
  return () => { off(); if (timer) clearTimeout(timer); };
}
