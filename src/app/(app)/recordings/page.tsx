import { getSession } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import { RecordingsHub } from "@/components/recordings/RecordingsHub";

export const metadata = { title: "Recordings" };

export default async function RecordingsPage() {
  // The session check runs alongside this page's first query instead of before it (it was one
  // extra round trip on every navigation); it is still awaited before anything is rendered.
  const sessionCheck = getSession();
  sessionCheck.catch(() => {});
  const supabase = await createClient();
  const { data } = await supabase.from("live_recordings").select("*").neq("status", "expired").order("created_at", { ascending: false }).limit(300);
  await sessionCheck; // redirects if the account may not use the app
  return <RecordingsHub recordings={data || []} now={new Date().toISOString()} />;
}
