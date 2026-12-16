/**
 * Saved accounts for "Switch account" — other GHL ONE sign-ins kept on THIS browser so a person
 * with more than one company e-mail can move between them without typing a password each time.
 *
 * Security model
 *  - Each saved account is a real, separate Supabase session. Switching swaps which one is active;
 *    nothing is merged, so every account keeps its own company, data and permissions, enforced by
 *    RLS exactly as if the person had signed out and in again.
 *  - What is kept is the session's refresh token, encrypted with AES-256-GCM under a server-only key,
 *    in an httpOnly cookie. Page scripts cannot read it (an injected script cannot steal the other
 *    accounts), and the browser cannot read or edit it without the key.
 *  - Entries expire VAULT_TTL_DAYS after they were saved; after that the password is needed again.
 *    "Remove" and "Sign out of all accounts" revoke the session on the server, not just the cookie.
 *  - At most MAX_SAVED other accounts.
 *  - Key: ACCOUNT_VAULT_SECRET, else PUSH_HOOK_SECRET (already on the server). With neither the
 *    feature is simply off.
 */
import "server-only";
import { cookies } from "next/headers";

export const VAULT_COOKIE = "ghl_accts";
export const MAX_SAVED = 3;
export const VAULT_TTL_DAYS = 14;
const TTL_MS = VAULT_TTL_DAYS * 24 * 60 * 60 * 1000;

export type VaultEntry = {
  /** user id */
  id: string;
  email: string;
  name: string;
  org: string | null;
  /** refresh token — never leaves the server */
  rt: string;
  /** when it was saved (ms) */
  saved: number;
  /** Companies this account is a member of, as they were when it was last active — a menu only;
   *  entering one is re-checked by set_active_workspace as that account. */
  orgs?: SavedOrg[];
};
/** `logo` is optional: entries saved before it existed have none until that account is used again. */
export type SavedOrg = { id: string; name: string; code: string | null; accent: string | null; logo?: string | null };
export type SavedAccount = Omit<VaultEntry, "rt">;

const enc = new TextEncoder();
const dec = new TextDecoder();
let keyPromise: Promise<CryptoKey | null> | null = null;

function vaultKey(): Promise<CryptoKey | null> {
  if (!keyPromise) {
    const secret = process.env.ACCOUNT_VAULT_SECRET || process.env.PUSH_HOOK_SECRET || "";
    keyPromise = secret
      ? crypto.subtle
          .digest("SHA-256", enc.encode("ghl-account-vault-v1:" + secret))
          .then((raw) => crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]))
      : Promise.resolve(null);
  }
  return keyPromise;
}

export async function vaultEnabled(): Promise<boolean> {
  return (await vaultKey()) !== null;
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The saved accounts on this browser, newest first, expired ones dropped. Never throws. */
export async function readVault(): Promise<VaultEntry[]> {
  try {
    const key = await vaultKey();
    if (!key) return [];
    const raw = (await cookies()).get(VAULT_COOKIE)?.value;
    if (!raw) return [];
    const [ivPart, dataPart] = raw.split(".");
    if (!ivPart || !dataPart) return [];
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(ivPart) }, key, fromB64url(dataPart));
    const list = JSON.parse(dec.decode(plain)) as VaultEntry[];
    if (!Array.isArray(list)) return [];
    const now = Date.now();
    return list
      .filter((e) => e && typeof e.id === "string" && typeof e.rt === "string" && now - e.saved < TTL_MS)
      .sort((a, b) => b.saved - a.saved)
      .slice(0, MAX_SAVED);
  } catch {
    // Tampered, from an old key, or unreadable: treat as empty rather than fail the request.
    return [];
  }
}

/** Replace the saved accounts. An empty list deletes the cookie. */
export async function writeVault(entries: VaultEntry[]): Promise<void> {
  const jar = await cookies();
  const key = await vaultKey();
  const seen = new Set<string>();
  const list = entries.filter((e) => !seen.has(e.id) && seen.add(e.id)).slice(0, MAX_SAVED);
  if (!key || list.length === 0) {
    jar.delete(VAULT_COOKIE);
    return;
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(list)));
  const oldest = Math.min(...list.map((e) => e.saved));
  jar.set(VAULT_COOKIE, `${b64url(iv)}.${b64url(new Uint8Array(data))}`, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: Math.max(60, Math.floor((oldest + TTL_MS - Date.now()) / 1000)),
  });
}

export function publicView(entries: VaultEntry[]): SavedAccount[] {
  return entries.map(({ id, email, name, org, saved, orgs }) => ({ id, email, name, org, saved, orgs: orgs || [] }));
}

/** Supabase's own session cookies (`sb-<ref>-auth-token`, possibly chunked `.0`, `.1`…). */
export async function clearSessionCookies(): Promise<void> {
  const jar = await cookies();
  for (const c of jar.getAll()) {
    if (/^sb-.+-auth-token(\.\d+)?$/.test(c.name)) jar.delete(c.name);
  }
  // The route guard's screen cache belongs to the account that is leaving.
  jar.delete("ghl_scr");
}
