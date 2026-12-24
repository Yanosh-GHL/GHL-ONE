import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/database.types";

type Notes = { note: string | null; manager_note: string | null; decision_note: string | null };

/**
 * A leave's reason and notes live in `leave_notes` (0102), not on the `leaves` row everybody can read, so
 * "who is on leave" is public while "why" is private to the employee, their managers and HR. Row-level
 * security on that table decides what comes back: for anybody else the lookup simply returns nothing and
 * the notes stay null. Call this after loading leave rows and use the returned rows from then on.
 */
export async function withLeaveNotes<T extends { id: string }>(supabase: SupabaseClient<Database>, rows: T[] | null | undefined): Promise<(T & Notes)[]> {
  const list = rows || [];
  const byId = new Map<string, Notes>();
  const ids = list.map((r) => r.id);
  for (let i = 0; i < ids.length; i += 100) {
    const { data } = await supabase.from("leave_notes").select("leave_id,note,manager_note,decision_note").in("leave_id", ids.slice(i, i + 100));
    for (const n of data || []) byId.set(n.leave_id, { note: n.note, manager_note: n.manager_note, decision_note: n.decision_note });
  }
  return list.map((r) => ({ ...r, ...(byId.get(r.id) || { note: null, manager_note: null, decision_note: null }) }));
}
