import { getSession } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import { isCompanySuperAdmin } from "@/lib/permissions";
import { Directory } from "@/components/people/Directory";
import { DIRECTORY_SELECT, type DirectoryPerson } from "@/components/people/types";

export const metadata = { title: "People" };

export default async function PeoplePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  // The session check runs alongside this page's first query instead of before it (it was one
  // extra round trip on every navigation); it is still awaited before anything is rendered.
  const sessionCheck = getSession();
  sessionCheck.catch(() => {});
  const sp = await searchParams;
  const supabase = await createClient();
  const [{ data }, canInvite] = await Promise.all([
    supabase.from("profiles").select(DIRECTORY_SELECT).eq("is_active", true).order("full_name"),
    isCompanySuperAdmin(),
  ]);
  await sessionCheck; // redirects if the account may not use the app
  return (
    <Directory
      people={(data || []) as DirectoryPerson[]}
      canInvite={canInvite}
      initial={{ q: typeof sp.q === "string" ? sp.q : undefined, department: typeof sp.department === "string" ? sp.department : undefined, view: sp.view === "org" ? "org" : "grid" }}
    />
  );
}
