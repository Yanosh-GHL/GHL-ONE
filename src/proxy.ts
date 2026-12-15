import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { matchScreen, type Screen } from "@/lib/screens";
import { SCREEN_COOKIE, TTL_MS, packScreens, unpackScreens } from "@/lib/screenCache";

// `/live/guest/<token>` is an external-guest capability link: the token itself is the
// credential (validated by `live_guest_lookup`), so the page and the token endpoint must be
// reachable without a company session. Nothing else under /live is public.
const PUBLIC_PATHS = ["/login", "/auth", "/pending", "/live/guest"];

export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options)
          );
        },
      },
    }
  );

  // getClaims() verifies the access token's signature locally against the project's cached
  // signing keys (and still refreshes an expired session through the cookies above), instead of
  // a round trip to the Auth server on every request as getUser() does. It falls back to
  // getUser() by itself for symmetric (HS*) tokens. This is a gate, not the authority: pages
  // still call getUser() in getSession(), and Postgres verifies the same token for every query.
  const { data: claimsData } = await supabase.auth.getClaims();
  const user = claimsData?.claims?.sub ? claimsData.claims : null;

  const { pathname } = request.nextUrl;
  const isPublic = PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(p + "/"));

  if (!user && pathname.startsWith("/api/")) {
    // Token-authenticated public endpoints (personal calendar feed, incoming webhooks, and the
    // push hook Postgres calls at /api/hooks/push/<secret>) and the harmless status probe.
    if (pathname === "/api/ai/status" || pathname.startsWith("/api/hooks/") || pathname.startsWith("/api/calendar/")) return response;
    // Guest join: the route itself requires a valid guest token and returns 401 for member joins.
    if (pathname === "/api/live/token") return response;
    // Saved accounts on this browser: the sign-in page offers "Continue as …" after a sign-out.
    // The route reads only its own encrypted httpOnly cookie and grants nothing (accountVault.ts).
    if (pathname === "/api/accounts") return response;
    return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  }
  if (!user && !isPublic) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.searchParams.set("next", pathname);
    return NextResponse.redirect(url);
  }
  if (user && pathname === "/login") {
    const url = request.nextUrl.clone();
    url.pathname = "/";
    url.search = "";
    return NextResponse.redirect(url);
  }

  // Screen governance — server-side, never only hidden menu items. Precedence lives in effective_screens().
  if (user && !isPublic && !pathname.startsWith("/api/") && pathname !== "/no-access") {
    // A signed, 60-second copy of the answer saves one database round trip (~170 ms to Seoul) on
    // every navigation and refresh. Anything doubtful falls through to Postgres. See screenCache.ts.
    const uid = String(user.sub);
    let screens = await unpackScreens(request.cookies.get(SCREEN_COOKIE)?.value, uid);
    let fresh: string | null = null;
    if (!screens) {
      const { data } = await supabase.rpc("effective_screens");
      screens = (data || []) as Screen[];
      fresh = await packScreens(uid, screens);
    }
    const screen = matchScreen(screens, pathname);
    if (screen && !screen.allowed) {
      await supabase.rpc("log_access_event", { p_kind: "denied", p_type: "screen", p_id: null, p_path: pathname, p_details: { screen: screen.key, source: screen.source } });
      const url = request.nextUrl.clone();
      url.pathname = "/no-access";
      url.search = "";
      url.searchParams.set("screen", screen.key);
      url.searchParams.set("from", pathname);
      return NextResponse.redirect(url);
    }
    if (fresh) {
      // Not httpOnly on purpose: the workspace switcher clears it, since the answer depends on the
      // company. The signature, not secrecy, is what stops it being edited.
      response.cookies.set(SCREEN_COOKIE, fresh, { path: "/", sameSite: "lax", secure: request.nextUrl.protocol === "https:", maxAge: Math.ceil(TTL_MS / 1000) });
    }
  }
  return response;
}

export const config = {
  // `sw.js` must be served straight from /public: a redirect to /login (or a screen-governance
  // round trip) would break service-worker registration and every push with it.
  //
  // `offline.html` for the same reason, one step further along: the worker precaches it at
  // install time, and `cache.add` throws on a redirect. Governed, it would never be stored, and
  // the fallback would silently not exist on the one occasion it is needed. It carries no company
  // data — it is a static "you are offline" card — so there is nothing for the proxy to protect.
  matcher: ["/((?!sb/|_next/static|_next/image|favicon.ico|manifest.json|sw.js|offline.html|icons|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)"],
};
