"use client";

import * as React from "react";
import { createClient } from "@/lib/supabase/client";
import { useSession } from "@/components/providers/SessionProvider";

/** What the attendance functions assume for somebody with no shift (`coalesce(sh.days, '{1,2,3,4,5}')`). */
const DB_DEFAULT = [1, 2, 3, 4, 5];

/**
 * The signed-in person's working days (ISO weekdays, Mon = 1 … Sun = 7), read from their own shift —
 * the same source the database uses to decide whether a missing day is an absence. Screens use it to
 * shade days off instead of assuming Saturday and Sunday (0089–0091: the working week is Mon–Sat).
 * `null` while loading.
 */
export function useWorkingDays(): number[] | null {
  const { profile } = useSession();
  const [days, setDays] = React.useState<number[] | null>(null);
  React.useEffect(() => {
    let alive = true;
    const supabase = createClient();
    (async () => {
      // The session's shift_id can be older than this page (a department move re-assigns it), so re-read it.
      const { data: me } = await supabase.from("profiles").select("shift_id").eq("id", profile.id).maybeSingle();
      const shiftId = me?.shift_id ?? null;
      if (!shiftId) { if (alive) setDays(DB_DEFAULT); return; }
      const { data: sh } = await supabase.from("shifts").select("days").eq("id", shiftId).maybeSingle();
      if (alive) setDays(sh?.days?.length ? sh.days : DB_DEFAULT);
    })().catch(() => { if (alive) setDays(DB_DEFAULT); });
    return () => { alive = false; };
  }, [profile.id]);
  return days;
}
