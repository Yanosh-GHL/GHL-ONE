import { redirect } from "next/navigation";
import { getAuthUser, getSession } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import { InboxClient } from "@/components/inbox/InboxClient";

export const metadata = { title: "Inbox" };

export default async function InboxPage() {
  // The queries need only the user id, which the token carries, so they run alongside the session
  // check instead of after it (one round trip to the database instead of two).
  const user = await getAuthUser();
  if (!user) redirect("/login");
  const supabase = await createClient();
  const horizon = new Date(new Date().getTime() + 48 * 3600_000).toISOString();
  const [, { data: notifications }, { data: tasks }] = await Promise.all([
    getSession(),
    supabase.from("notifications").select("*").eq("user_id", user.id).order("created_at", { ascending: false }).limit(200),
    supabase
      .from("tasks")
      .select("id,title,status,priority,due_date,project_id,assignee_id,waiting_on,waiting_on_user_id")
      .eq("assignee_id", user.id)
      .not("due_date", "is", null)
      .lte("due_date", horizon)
      .not("status", "in", "(done,cancelled)")
      .order("due_date", { ascending: true })
      .limit(50),
  ]);
  // Meetings named in these notifications that have since been called off, so an old "Meeting: …" invite
  // is not read as an appointment that still stands.
  const meetingIds = [...new Set((notifications || []).filter((n) => n.entity_type === "meeting" && n.entity_id).map((n) => n.entity_id as string))];
  const { data: cancelled } = meetingIds.length
    ? await supabase.from("meetings").select("id").in("id", meetingIds).not("cancelled_at", "is", null)
    : { data: [] as { id: string }[] };
  return <InboxClient initial={notifications || []} dueTasks={tasks || []} cancelledMeetingIds={(cancelled || []).map((m) => m.id)} />;
}
