import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import type { Database } from "@/lib/database.types";

/**
 * Optional timing log for every server-side Supabase call (diagnostics only).
 * Off unless SB_TIMING=1 is set in the environment; it never changes a request, it only prints
 * `[sb] 182ms 200 GET rest/v1/profiles` to the server console, so slow queries and RPCs can be
 * found from real navigation instead of guessed.
 */
const TIMING = process.env.SB_TIMING === "1";
const timedFetch: typeof fetch = async (input, init) => {
  const started = performance.now();
  const res = await fetch(input, init);
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const path = url.replace(/^https?:\/\/[^/]+\//, "").split("?")[0];
  const method = (init?.method || "GET").toUpperCase();
  console.log(`[sb] ${Math.round(performance.now() - started)}ms ${res.status} ${method} ${path}`);
  return res;
};

export async function createClient() {
  const cookieStore = await cookies();
  return createServerClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      ...(TIMING ? { global: { fetch: timedFetch } } : {}),
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            );
          } catch {
            // Called from a Server Component — the proxy refreshes sessions.
          }
        },
      },
    }
  );
}
