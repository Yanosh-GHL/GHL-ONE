// Browser traffic to Supabase goes through the app's own origin (`/sb/*`), because some Indian
// networks block `*.supabase.co` outright — the browser then reports a bare "Failed to fetch" on
// sign-in and password reset while the service itself is healthy. Netlify proxies `/sb/*` to the
// project at the CDN (netlify.toml); `next.config.ts` carries the same rewrite for `next dev`.
//
// The client keeps the real project URL, so the auth cookie name (`sb-<ref>-auth-token`), the
// server client and Realtime are all unchanged — only the HTTP requests are redirected. Realtime is
// a WebSocket, which a Netlify rewrite cannot carry, so on a blocked network live updates still need
// the direct connection.

export const SUPABASE_PROXY_PATH = "/sb";

const ORIGIN = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/+$/, "");

// Large uploads (recordings) go direct: a proxied request is subject to the CDN's time limit.
const DIRECT_UPLOAD_BYTES = 4 * 1024 * 1024;

/** Rewrite a Supabase URL onto the same-origin proxy. Anything else is returned untouched. */
export function viaProxy<T extends string | null | undefined>(url: T): T {
  if (!url || !ORIGIN || !url.startsWith(ORIGIN + "/")) return url;
  return (SUPABASE_PROXY_PATH + url.slice(ORIGIN.length)) as T;
}

function bodySize(body: BodyInit | null | undefined): number {
  if (!body) return 0;
  if (typeof body === "string") return body.length;
  if (body instanceof Blob) return body.size;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (body instanceof FormData) {
    let n = 0;
    body.forEach((v) => { n += typeof v === "string" ? v.length : v.size; });
    return n;
  }
  return Infinity; // a stream has no known size — do not risk the proxy's time limit
}

// A request that never answers used to leave every Save button spinning until the page was
// reloaded: nothing below the form had a time limit, so the form's "stop loading" line never ran.
// After this long the request fails like any other network error and the form shows a message.
// Uploads are exempt — a large file on a slow connection can legitimately take longer.
export const REQUEST_TIMEOUT_MS = 45_000;

/** Run `send` with a signal that aborts after REQUEST_TIMEOUT_MS (or when the caller aborts).
 *  The timer is cleared as soon as the response arrives. */
function timed(input: RequestInfo | URL, init: RequestInit | undefined, send: (init: RequestInit) => Promise<Response>): Promise<Response> {
  const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const err = new Error("the server took too long to answer");
    err.name = "TimeoutError";
    controller.abort(err);
  }, REQUEST_TIMEOUT_MS);
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else callerSignal.addEventListener("abort", () => controller.abort(callerSignal.reason), { once: true });
  }
  return send({ ...init, signal: controller.signal }).finally(() => clearTimeout(timer));
}

/** `fetch` for the browser Supabase client: same request, sent via `/sb` unless it is a large upload. */
export const proxiedFetch: typeof fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
  const isUpload = url.includes("/storage/v1/upload/") ||
    (url.includes("/storage/v1/object/") && (method === "POST" || method === "PUT"));

  const target = viaProxy(url);
  if (isUpload) {
    if (target === url || bodySize(init?.body) > DIRECT_UPLOAD_BYTES) return fetch(input, init);
    return input instanceof Request ? fetch(new Request(target, input), init) : fetch(target, init);
  }

  // A clock action is the one request people fire and then immediately close the tab or the
  // laptop lid on ("Clock out" at the end of the day). `keepalive` lets the browser finish sending
  // it after the page is gone. Body is a few hundred bytes, far under the 64 KB keepalive limit.
  if (method === "POST" && /\/rest\/v1\/rpc\/clock(\?|$)/.test(url)) init = { ...init, keepalive: true };

  if (target === url) return timed(input, init, (opts) => fetch(input, opts));
  return timed(input, init, (opts) => input instanceof Request ? fetch(new Request(target, input), opts) : fetch(target, opts));
};
