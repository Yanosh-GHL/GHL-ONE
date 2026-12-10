import { redirect } from "next/navigation";
import { cache } from "react";
import { createClient } from "@/lib/supabase/server";
import type { Profile } from "@/lib/utils";

export type Session = {
  userId: string;
  email: string;
  profile: Profile;
};

/**
 * Who is signed in, from the access token. Cached for the request.
 *
 * getClaims() verifies the token's ES256 signature locally against the project's signing keys
 * (fetched once and cached across requests), so it costs no network round trip, where getUser()
 * asked the Auth server on every page render. Postgres verifies the same token on every query, and
 * the profile read below still decides whether the account may use the app (active, not frozen).
 */
export const getAuthUser = cache(async (): Promise<{ id: string; email: string } | null> => {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  const claims = data?.claims;
  if (!claims?.sub) return null;
  return { id: claims.sub, email: typeof claims.email === "string" ? claims.email : "" };
});

/** Load the signed-in user and their profile. Redirects to /login or /pending as needed. */
export const getSession = cache(async (): Promise<Session> => {
  const user = await getAuthUser();
  if (!user) redirect("/login");
  const supabase = await createClient();
  const { data: profile } = await supabase.from("profiles").select("*").eq("id", user.id).maybeSingle();
  if (!profile) redirect("/pending");
  if (!profile.is_active) redirect("/pending");
  // A frozen (suspended) person keeps is_active but every RLS read already refuses them; show them
  // their status instead of an empty shell. /pending only sends back here for status "active".
  if (profile.frozen) redirect("/pending");
  return { userId: user.id, email: user.email || profile.email, profile };
});

export const getSessionOptional = cache(async (): Promise<Session | null> => {
  const user = await getAuthUser();
  if (!user) return null;
  const supabase = await createClient();
  const { data: profile } = await supabase.from("profiles").select("*").eq("id", user.id).maybeSingle();
  if (!profile) return null;
  return { userId: user.id, email: user.email || profile.email, profile };
});
