import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { createClient as createPlainClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import type { Database } from "@/lib/database.types";
import { MAX_SAVED, clearSessionCookies, publicView, readVault, vaultEnabled, writeVault, type SavedOrg, type VaultEntry } from "@/lib/accountVault";

export const dynamic = "force-dynamic";

/**
 * Saved accounts on this browser (see src/lib/accountVault.ts).
 *
 * GET  → { enabled, current, saved[], max }
 * POST { action: "add" }            save the active account, then sign in to another (no password lost)
 * POST { action: "switch", id }     make a saved account the active one; the active one is saved
 * POST { action: "remove", id }     revoke a saved account's session and forget it
 * POST { action: "signout_all" }    revoke every saved account and sign out of the active one
 * GET  ?check=1                    → { duplicate } — is the signed-in account ALSO saved here?
 * POST { action: "reconcile" }      resolve that duplicate: keep the saved session, end the new one
 *
 * Reachable without an active session (the proxy lets /api/accounts through) so the sign-in page can
 * offer "Continue as …" after a sign-out. Nothing here grants anything: a switch only re-activates a
 * session the person already signed in to on this browser, and RLS judges every request after it.
 */

type Current = { id: string; email: string; name: string; org: string | null; orgs: SavedOrg[] };

async function currentAccount() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { supabase, user: null, current: null as Current | null, refreshToken: null as string | null };
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const [{ data: p }, { data: ws }] = await Promise.all([
    supabase.from("profiles").select("full_name,email,org_id").eq("id", user.id).maybeSingle(),
    supabase.rpc("my_workspaces"),
  ]);
  // The companies this account belongs to (member mode only — Administrator Mode is never offered
  // through a saved account, it always goes through the reason prompt).
  type W = { org_id: string; name: string; tenant_code: string | null; accent_color: string | null; logo_url: string | null; mode: string };
  const list = (Array.isArray(ws) ? (ws as unknown as W[]) : []).filter((w) => w.mode === "member");
  // The logo is kept so the switcher can show it while another account is signed in (that account
  // cannot read this company's row). A very long URL is dropped to keep the vault cookie small.
  const logoOf = (u: string | null | undefined) => (u && u.length <= 300 ? u : null);
  const orgs: SavedOrg[] = list.slice(0, 4).map((w) => ({ id: w.org_id, name: w.name.slice(0, 48), code: w.tenant_code, accent: w.accent_color, logo: logoOf(w.logo_url) }));
  const home = list.find((w) => w.org_id === p?.org_id);
  let org: string | null = home?.name ?? null;
  let homeLogo: string | null = null;
  if (!org && p?.org_id) {
    const { data: o } = await supabase.from("organizations").select("name,logo_url").eq("id", p.org_id).maybeSingle();
    org = o?.name ?? null;
    homeLogo = logoOf(o?.logo_url);
  }
  if (p?.org_id && !orgs.some((o) => o.id === p.org_id) && org) orgs.unshift({ id: p.org_id, name: org, code: null, accent: null, logo: homeLogo });
  const current: Current = { id: user.id, email: p?.email || user.email || "", name: p?.full_name || user.email || "Account", org, orgs };
  return { supabase, user, current, refreshToken: session?.refresh_token ?? null, sessionId: sessionIdOf(session?.access_token) };
}

/** The `session_id` claim of an access token (the JWT is already verified by whoever issued it to us). */
function sessionIdOf(accessToken: string | null | undefined): string | null {
  try {
    const part = accessToken?.split(".")[1];
    if (!part) return null;
    const json = JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")) as { session_id?: unknown };
    return typeof json.session_id === "string" ? json.session_id : null;
  } catch {
    return null;
  }
}

/**
 * Ends a saved session on the server, so a removed account cannot be revived from an old cookie.
 * `spare` is the session in use: if `rt` turns out to belong to it (refresh tokens rotate, so an
 * older token can still resolve to the live session), it is left alone — never sign out the session
 * the person is using.
 */
async function revoke(rt: string, spare?: string | null) {
  try {
    const c = createPlainClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const { data } = await c.auth.refreshSession({ refresh_token: rt });
    if (!data.session) return;
    if (spare && sessionIdOf(data.session.access_token) === spare) return;
    await c.auth.signOut({ scope: "local" });
  } catch {
    /* already expired or revoked — nothing to end */
  }
}

/**
 * End the sessions of saved entries for `userId` that are not `keepRt`. Used wherever an entry for
 * the active account is about to be replaced, so an older session of the same account is ended
 * rather than silently dropped from the list while staying valid on the server.
 */
async function revokeStale(vault: VaultEntry[], userId: string, keepRt: string | null, liveSession: string | null | undefined) {
  await Promise.all(vault.filter((e) => e.id === userId && e.rt !== keepRt).map((e) => revoke(e.rt, liveSession)));
}

export async function GET(req: Request) {
  const enabled = await vaultEnabled();
  if (new URL(req.url).searchParams.get("check") === "1") {
    // Cheap: the token's own claims (no profile or company reads), asked once per page load.
    if (!enabled) return NextResponse.json({ duplicate: false });
    const supabase = await createClient();
    const { data } = await supabase.auth.getClaims();
    const id = data?.claims?.sub;
    const duplicate = !!id && (await readVault()).some((e) => e.id === id);
    return NextResponse.json({ duplicate });
  }
  const { current } = await currentAccount();
  const saved = enabled ? publicView((await readVault()).filter((e) => e.id !== current?.id)) : [];
  return NextResponse.json({ enabled, current, saved, max: MAX_SAVED });
}

export async function POST(req: Request) {
  if (!(await vaultEnabled())) return NextResponse.json({ ok: false, error: "Account switching is not configured on this server." }, { status: 400 });
  let body: { action?: string; id?: string; org?: string } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    body = {};
  }
  const vault = await readVault();

  if (body.action === "add") {
    const { current, refreshToken, sessionId } = await currentAccount();
    if (!current || !refreshToken) return NextResponse.json({ ok: false, error: "Sign in first." }, { status: 401 });
    // An older saved session of this same account (it was signed in to again) is ended, not orphaned.
    await revokeStale(vault, current.id, refreshToken, sessionId);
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
    const { supabase, current, refreshToken, sessionId } = await currentAccount();
    // Activates the saved session: the server client writes its cookies.
    const { data, error } = await supabase.auth.refreshSession({ refresh_token: target.rt });
    if (error || !data.session || data.user?.id !== target.id) {
      await writeVault(vault.filter((e) => e.id !== target.id));
      return NextResponse.json({ ok: false, error: "That account's saved sign-in has expired. Sign in to it again." }, { status: 401 });
    }
    if (current && refreshToken && current.id !== target.id) await revokeStale(vault, current.id, refreshToken, sessionId);
    const rest = vault.filter((e) => e.id !== target.id && e.id !== current?.id);
    const keep: VaultEntry[] = current && refreshToken && current.id !== target.id ? [{ ...current, rt: refreshToken, saved: Date.now() }] : [];
    await writeVault([...keep, ...rest]);
    // Land in the company that was picked, as the new account. set_active_workspace re-checks the
    // membership; if it was removed meanwhile, the account's own company is used and we say so.
    let warning: string | null = null;
    const org = typeof body.org === "string" && /^[0-9a-f-]{36}$/i.test(body.org) ? body.org : null;
    if (org) {
      const { error: wsErr } = await supabase.rpc("set_active_workspace", { p_org: org });
      if (wsErr) {
        warning = "You no longer have access to that company with this account, so you are in its own company.";
        await supabase.rpc("leave_admin_mode");
      }
    }
    await supabase.rpc("log_account_switch", { p_from: current?.email || undefined });
    // The route guard's screen cache belongs to the account that left.
    const { cookies } = await import("next/headers");
    (await cookies()).delete("ghl_scr");
    return NextResponse.json({ ok: true, redirect: "/", warning });
  }

  if (body.action === "reconcile") {
    // The signed-in account is also saved on this browser: it was signed in to again (password,
    // reset link, confirmation link) instead of being picked from the list. Keep the session saved
    // first — it is the one the person already had — and end the new duplicate. Other saved
    // accounts are not touched.
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ ok: true, duplicate: false });
    const target = vault.find((e) => e.id === user.id);
    if (!target) return NextResponse.json({ ok: true, duplicate: false });
    const {
      data: { session: fresh },
    } = await supabase.auth.getSession();
    // Activates the saved session: the server client writes its cookies.
    const { data, error } = await supabase.auth.refreshSession({ refresh_token: target.rt });
    if (error || !data.session || data.user?.id !== target.id) {
      // The saved sign-in had expired, so the new session is the only one: just forget the old entry.
      await writeVault(vault.filter((e) => e.id !== target.id));
      return NextResponse.json({ ok: true, duplicate: false });
    }
    // End the new duplicate — unless it is in fact the very session that was saved.
    const kept = sessionIdOf(data.session.access_token);
    if (fresh?.refresh_token && kept && sessionIdOf(fresh.access_token) !== kept) await revoke(fresh.refresh_token, kept);
    // The account is active again, so it leaves the saved list (the same rule "switch" follows).
    await writeVault(vault.filter((e) => e.id !== target.id));
    (await cookies()).delete("ghl_scr");
    return NextResponse.json({ ok: true, duplicate: true, redirect: "/" });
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
