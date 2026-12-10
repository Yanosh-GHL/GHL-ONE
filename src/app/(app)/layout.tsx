import { redirect } from "next/navigation";
import { getAuthUser, getSession } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import { SessionProvider } from "@/components/providers/SessionProvider";
import { AppShell } from "@/components/shell/AppShell";
import { ActivityProvider } from "@/components/providers/ActivityProvider";
import { PendingPoliciesBanner } from "@/components/policies/PendingPoliciesBanner";
import type { Screen } from "@/lib/screens";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  // The shell's queries need only the user id, which comes from the token without a round trip,
  // so they run alongside the profile read instead of waiting for it. If the account may not use
  // the app, getSession() redirects and the other results are discarded (RLS returns them nothing).
  const user = await getAuthUser();
  if (!user) redirect("/login");
  const supabase = await createClient();
  const [session, { data: departments }, { data: people }, { count: inbox }, { count: approvals }, { data: unread }, { data: screens }, { data: platformAdmin }, { data: platformRole }, { data: perms }] = await Promise.all([
    getSession(),
    supabase.from("departments").select("*").order("position"),
    supabase.from("profiles").select("id,full_name,avatar_url,designation,department_id,role,presence,email").eq("is_active", true).order("full_name"),
    supabase.from("notifications").select("id", { count: "exact", head: true }).eq("user_id", user.id).is("read_at", null),
    supabase.from("approvals").select("id", { count: "exact", head: true }).eq("approver_id", user.id).eq("status", "pending"),
    supabase.rpc("my_unread_counts"),
    supabase.rpc("effective_screens"),
    supabase.rpc("is_platform_admin"),
    supabase.rpc("platform_role"),
    // The keys this person actually holds, so the UI can stop offering controls that would only
    // be refused. Convenience only — `has_perm` still decides in the database on every request.
    supabase.rpc("effective_permissions"),
  ]);
  const permissions = Array.isArray(perms)
    ? (perms as unknown as { key: string; allowed: boolean }[]).filter((p) => p.allowed).map((p) => p.key)
    : [];
  const chat = (unread || []).reduce((a, r) => a + Number(r.unread || 0), 0);

  return (
    <SessionProvider value={{ profile: session.profile, departments: departments || [], people: people || [], screens: ((screens || []) as Screen[]), platformAdmin: !!platformAdmin, platformRole: (platformRole as string | null) ?? null, permissions }}>
      <ActivityProvider>
        <AppShell initialCounts={{ inbox: inbox || 0, approvals: approvals || 0, chat }}>
          <PendingPoliciesBanner className="mx-[var(--s3)] mt-[var(--s3)]" />
          {children}
        </AppShell>
      </ActivityProvider>
    </SessionProvider>
  );
}
