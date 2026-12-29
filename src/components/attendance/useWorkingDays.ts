"use client";

import * as React from "react";
import { createClient } from "@/lib/supabase/client";
import { useSession } from "@/components/providers/SessionProvider";

/** What the attendance functions assume for somebody with no shift (`coalesce(sh.days, '{1,2,3,4,5}')`, end 18:30). */
const DB_DEFAULT: MyShift = { days: [1, 2, 3, 4, 5], start: "09:30", end: "18:30" };

export type MyShift = { /** ISO weekdays, Mon = 1 … Sun = 7 */ days: number[]; /** "HH:MM" in IST */ start: string; end: string };

/**
 * The signed-in person's shift — working days, start and end time — read from their own shift, the same
 * source the database uses to decide whether a missing day is an absence (0089–0091: Mon–Sat,
 * 10:00–19:00, IT & Technology 10:00–18:00). `null` while loading.
 */
export function useMyShift(): MyShift | null {
  const { profile } = useSession();
  const [shift, setShift] = React.useState<MyShift | null>(null);
  React.useEffect(() => {
    let alive = true;
    const supabase = createClient();
    (async () => {
      // The session's shift_id can be older than this page (a department move re-assigns it), so re-read it.
      const { data: me } = await supabase.from("profiles").select("shift_id").eq("id", profile.id).maybeSingle();
      const shiftId = me?.shift_id ?? null;
      if (!shiftId) { if (alive) setShift(DB_DEFAULT); return; }
      const { data: sh } = await supabase.from("shifts").select("days,start_time,end_time").eq("id", shiftId).maybeSingle();
      if (alive) setShift(sh ? { days: sh.days?.length ? sh.days : DB_DEFAULT.days, start: (sh.start_time || DB_DEFAULT.start).slice(0, 5), end: (sh.end_time || DB_DEFAULT.end).slice(0, 5) } : DB_DEFAULT);
    })().catch(() => { if (alive) setShift(DB_DEFAULT); });
    return () => { alive = false; };
  }, [profile.id]);
  return shift;
}

/** Just the working days of `useMyShift()`. */
export function useWorkingDays(): number[] | null {
  return useMyShift()?.days ?? null;
}
