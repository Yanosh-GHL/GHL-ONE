import { getSession } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import { Retros, type RetroRow } from "@/components/retros/Retros";

export const metadata = { title: "Retrospectives" };

export default async function RetrosPage() {
  // The session check runs alongside this page's first query instead of before it (it was one
  // extra round trip on every navigation); it is still awaited before anything is rendered.
  const sessionCheck = getSession();
  sessionCheck.catch(() => {});
  const supabase = await createClient();
  const [{ data: rows }, { data: teams }] = await Promise.all([
    supabase.from("retrospectives").select("*, project:projects(id,name), team:teams(id,name)").order("created_at", { ascending: false }).limit(200),
    supabase.from("teams").select("id,name").order("name"),
  ]);
  await sessionCheck; // redirects if the account may not use the app
  return <Retros rows={(rows || []) as RetroRow[]} teams={teams || []} />;
}
