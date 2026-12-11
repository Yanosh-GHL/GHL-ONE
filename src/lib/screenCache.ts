/**
 * A short-lived, signed copy of `effective_screens()` for the route guard (`src/proxy.ts`).
 *
 * Why: the guard asked Postgres for the viewer's screens on EVERY navigation and every
 * `router.refresh()`, before the page could start rendering. The database is in Seoul and the
 * people are in India, so that one call cost ~170-190 ms on every click, every time, for an
 * answer that changes only when an administrator edits a screen rule.
 *
 * What: the guard keeps the answer in a cookie for `TTL_MS`, signed with HMAC-SHA256 so it cannot
 * be edited in the browser. The cookie is a cache, never the authority:
 *   - missing, expired, unsigned, tampered, too large, or for another user → ask Postgres, exactly
 *     as before;
 *   - switching company clears it (WorkspaceSwitcher), because the answer depends on the company;
 *   - every row of data is still checked by RLS in Postgres on every query, so a cached "allowed"
 *     can at worst show a page frame for up to `TTL_MS` after a rule is tightened — never data the
 *     person may not read.
 * A rule change therefore reaches the route guard within `TTL_MS`; the sidebar (rendered from the
 * layout's own fresh `effective_screens` call) reflects it on the next refresh.
 *
 * No new configuration: the key is derived from a server-only secret the app already has
 * (`SCREEN_CACHE_SECRET`, else `PUSH_HOOK_SECRET`). With neither set the cache is simply off.
 */
import type { Screen } from "@/lib/screens";

export const SCREEN_COOKIE = "ghl_scr";
export const TTL_MS = 60_000;
/** Browsers cap a cookie at ~4 KB; stay well under it or do not cache at all. */
const MAX_COOKIE = 3500;

type Packed = { u: string; e: number; s: [string, 0 | 1, string, string][] };

const enc = new TextEncoder();
let keyPromise: Promise<CryptoKey | null> | null = null;

function hmacKey(): Promise<CryptoKey | null> {
  if (!keyPromise) {
    const secret = process.env.SCREEN_CACHE_SECRET || process.env.PUSH_HOOK_SECRET || "";
    keyPromise = secret
      ? crypto.subtle.importKey("raw", enc.encode("ghl-screen-cache-v1:" + secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])
      : Promise.resolve(null);
  }
  return keyPromise;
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

/** The cookie value for these screens, or null when it cannot (or should not) be cached. */
export async function packScreens(userId: string, screens: Screen[]): Promise<string | null> {
  const key = await hmacKey();
  if (!key || !screens.length) return null;
  // Only what the guard needs: the path to match, the verdict, and — for a refusal — the key and
  // source it logs and redirects with.
  const payload: Packed = {
    u: userId,
    e: Date.now() + TTL_MS,
    s: screens.map((x) => [x.path, x.allowed ? 1 : 0, x.allowed ? "" : x.key, x.allowed ? "" : String(x.source ?? "")]),
  };
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body))));
  const value = `${body}.${sig}`;
  return value.length > MAX_COOKIE ? null : value;
}

/** The cached screens, or null when the cookie is absent, stale, someone else's or not genuine. */
export async function unpackScreens(value: string | undefined, userId: string): Promise<Screen[] | null> {
  if (!value) return null;
  const key = await hmacKey();
  if (!key) return null;
  const dot = value.indexOf(".");
  if (dot <= 0) return null;
  const body = value.slice(0, dot);
  try {
    const ok = await crypto.subtle.verify("HMAC", key, fromB64url(value.slice(dot + 1)), enc.encode(body));
    if (!ok) return null;
    const p = JSON.parse(new TextDecoder().decode(fromB64url(body))) as Packed;
    if (p.u !== userId || typeof p.e !== "number" || p.e < Date.now() || !Array.isArray(p.s)) return null;
    return p.s.map(([path, allowed, k, source]) => ({ key: k, label: "", path, grp: "", allowed: allowed === 1, source, sort_order: 0 }));
  } catch {
    return null;
  }
}
