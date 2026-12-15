import { NextResponse } from "next/server";
import { createClient as createPlainClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import type { Database } from "@/lib/database.types";
import { MAX_SAVED, clearSessionCookies, publicView, readVault, vaultEnabled, writeVault, type VaultEntry } from "@/lib/accountVault";

export const dynamic = "force-dynamic";

/**
 * Saved accounts on this browser (see src/lib/accountVault.ts).
 *
 * GET  → { enabled, current, saved[], max }
 * POST { action: "add" }            save the active account, then sign in to another (no password lost)
 * POST { action: "switch", id }     make a saved account the active one; the active one is saved
 * POST { action: "remove", id }     revoke a saved account's session and forget it
 * POST { action: "signout_all" }    revoke every saved account and sign out of the active one
 *
 * Reachable without an active session (the proxy lets /api/accounts through) so the sign-in page can
 * offer "Continue as …" after a sign-out. Nothing here grants anything: a switch only re-activates a
 * session the person already signed in to on this browser, and RLS judges every request after it.
 */

type Current = { id: string; email: string; name: string; org: string | null };

async function currentAccount() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { supabase, user: null, current: null as Current | null, refreshToken: null as string | null };
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const { data: p } = await supabase.from("profiles").select("full_name,email,org_id").eq("id", user.id).maybeSingle();
  let org: string | null = null;
  if (p?.org_id) {
    const { data: o } = await supabase.from("organizations").select("name").eq("id", p.org_id).maybeSingle();
    org = o?.name ?? null;
  }
  const current: Current = { id: user.id, email: p?.email || user.email || "", name: p?.full_name || user.email || "Account", org };
  return { supabase, user, current, refreshToken: session?.refresh_token ?? null };
}

/** Ends a saved session on the server, so a removed account cannot be revived from an old cookie. */
async function revoke(rt: string) {
  try {
    const c = createPlainClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const { data } = await c.auth.refreshSession({ refresh_token: rt });
    if (data.session) await c.auth.signOut({ scope: "local" });
  } catch {
    /* already expired or revoked — nothing to end */
  }
}

export async function GET() {
  const enabled = await vaultEnabled();
  const { current } = await currentAccount();
  const saved = enabled ? publicView((await readVault()).filter((e) => e.id !== current?.id)) : [];
  return NextResponse.json({ enabled, current, saved, max: MAX_SAVED });
}

export async function POST(req: Request) {
  if (!(await vaultEnabled())) return NextResponse.json({ ok: false, error: "Account switching is not configured on this server." }, { status: 400 });
  let body: { action?: string; id?: string } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    body = {};
  }
  const vault = await readVault();

  if (body.action === "add") {
    const { current, refreshToken } = await currentAccount();
    if (!current || !refreshToken) return NextResponse.json({ ok: false, error: "Sign in first." }, { status: 401 });
    const others = vault.filter((e) => e.id !== current.id);
    if (others.length >= MAX_SAVED) {
      return NextResponse.json({ ok: false, error: `You can keep up to ${MAX_SAVED + 1} accounts on this browser. Remove one first.` }, { status: 400 });
    }
    // Keep the active account, then step out of it WITHOUT revoking it (a sign-out would end the
    // very session we just saved).
    await writeVault([{ ...current, rt: refreshToken, saved: Date.now() }, ...others]);
    await clearSessionCookies();
    return NextResponse.json({ ok: true, redirect: "/login?add=1" });
  }

  if (body.action === "switch") {
    const target = vault.find((e) => e.id === body.id);
    if (!target) return NextResponse.json({ ok: false, error: "That account is no longer saved on this browser. Sign in to it again." }, { status: 404 });
    const { supabase, current, refreshToken } = await currentAccount();
    // Activates the saved session: the server client writes its cookies.
    const { data, error } = await supabase.auth.refreshSession({ refresh_token: target.rt });
    if (error || !data.session || data.user?.id !== target.id) {
      await writeVault(vault.filter((e) => e.id !== target.id));
      return NextResponse.json({ ok: false, error: "That account's saved sign-in has expired. Sign in to it again." }, { status: 401 });
    }
    const rest = vault.filter((e) => e.id !== target.id && e.id !== current?.id);
    const keep: VaultEntry[] = current && refreshToken && current.id !== target.id ? [{ ...current, rt: refreshToken, saved: Date.now() }] : [];
    await writeVault([...keep, ...rest]);
    // The route guard's screen cache belongs to the account that left.
    const { cookies } = await import("next/headers");
    (await cookies()).delete("ghl_scr");
    return NextResponse.json({ ok: true, redirect: "/" });
  }

  if (body.action === "remove") {
    const target = vault.find((e) => e.id === body.id);
    if (target) await revoke(target.rt);
    await writeVault(vault.filter((e) => e.id !== body.id));
    return NextResponse.json({ ok: true });
  }

  if (body.action === "signout_all") {
    await Promise.all(vault.map((e) => revoke(e.rt)));
    await writeVault([]);
    const supabase = await createClient();
    await supabase.auth.signOut();
    await clearSessionCookies();
    return NextResponse.json({ ok: true, redirect: "/login" });
  }

  return NextResponse.json({ ok: false, error: "Unknown action." }, { status: 400 });
}
