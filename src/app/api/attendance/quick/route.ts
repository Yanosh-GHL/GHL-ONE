import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

/**
 * POST /api/attendance/quick { action: "clock_out" | "still_working", minutes?: number | null }
 *
 * The buttons on a check-out reminder push notification (0093). Called by the service worker, so it
 * must work without a page open: it is same-origin and the session cookie rides along. Both RPCs
 * act on the caller only (auth.uid()), so a session is all there is to check here.
 */
export async function POST(req: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ ok: false, error: "Not signed in" }, { status: 401 });

  let body: { action?: string; minutes?: number | null } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    body = {};
  }

  if (body.action === "clock_out") {
    const { data, error } = await supabase.rpc("clock", { p_kind: "clock_out", p_mode: "office", p_source: "web" });
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 400 });
    return NextResponse.json({ ok: true, result: data });
  }

  if (body.action === "still_working") {
    const minutes = body.minutes === null ? null : Number.isFinite(Number(body.minutes)) ? Math.round(Number(body.minutes)) : 60;
    const { data, error } = await supabase.rpc("confirm_still_working", { p_minutes: minutes });
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 400 });
    return NextResponse.json({ ok: true, result: data });
  }

  return NextResponse.json({ ok: false, error: "action must be clock_out or still_working" }, { status: 400 });
}
