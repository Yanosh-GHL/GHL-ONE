import { getSession } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import { Experiments, type ExperimentRow } from "@/components/experiments/Experiments";

export const metadata = { title: "Experiments" };

export default async function ExperimentsPage() {
  // The session check runs alongside this page's first query instead of before it (it was one
  // extra round trip on every navigation); it is still awaited before anything is rendered.
  const sessionCheck = getSession();
  sessionCheck.catch(() => {});
  const supabase = await createClient();
  const [{ data: rows }, { data: ideas }] = await Promise.all([
    supabase.from("experiments").select("*, idea:ideas(id,title)").order("created_at", { ascending: false }).limit(200),
    supabase.from("ideas").select("id,title").order("created_at", { ascending: false }).limit(200),
  ]);
  await sessionCheck; // redirects if the account may not use the app
  return <Experiments rows={(rows || []) as ExperimentRow[]} ideas={ideas || []} />;
}
