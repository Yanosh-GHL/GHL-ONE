import { getSession } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import { LeaveClient, type LeaveData } from "@/components/leave/LeaveClient";
import { addDays, istDay } from "@/components/attendance/attendanceUtils";
import { withLeaveNotes } from "@/lib/leaveNotes";

export const metadata = { title: "Leave" };

export default async function LeavePage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const sp = await searchParams;
  const { profile } = await getSession();
  const supabase = await createClient();
  const today = istDay();
  const yearStart = `${today.slice(0, 4)}-01-01`;
  const awayEnd = addDays(today, 20);

  const [{ data: balances }, { data: types }, { data: mine }, { data: team }, { data: holidays }, { data: tasks }, { data: approvePerm }, { data: hrPerm }, { data: myPermissions }, { data: teamPermissions }, { data: awayPermissions }, { data: attSettings }] = await Promise.all([
    supabase.rpc("my_leave_balances", { p_user: profile.id }),
    supabase.from("leave_types").select("*").eq("active", true).order("position"),
    supabase.from("leaves").select("*").eq("user_id", profile.id).gte("ends_on", yearStart).order("starts_on", { ascending: false }).limit(60),
    supabase.from("leaves").select("*").neq("user_id", profile.id).or(`status.eq.pending,ends_on.gte.${yearStart}`).order("starts_on", { ascending: false }).limit(400),
    supabase.from("company_holidays").select("id,day,name,description").gte("day", yearStart).order("day").limit(60),
    supabase.from("tasks").select("id,title,due_date,priority").eq("assignee_id", profile.id).not("status", "in", "(done,cancelled)").order("due_date", { ascending: true, nullsFirst: false }).limit(80),
    supabase.rpc("has_admin_perm", { perm: "leave.approve" }),
    supabase.rpc("has_admin_perm", { perm: "hr.manage" }),
    supabase.from("hourly_permissions").select("*").eq("user_id", profile.id).gte("day", yearStart).order("day", { ascending: false }).order("start_time", { ascending: false }).limit(100),
    supabase.from("hourly_permissions").select("*").neq("user_id", profile.id).or(`status.eq.pending,day.gte.${yearStart}`).order("day", { ascending: false }).order("start_time", { ascending: false }).limit(200),
    supabase.rpc("whos_away_permissions", { p_from: today, p_to: awayEnd }),
    supabase.rpc("attendance_settings"),
  ]);

  // The reason and notes are private (0102): they come from leave_notes, where RLS returns only what this person may read.
  const [mineWithNotes, teamWithNotes] = await Promise.all([withLeaveNotes(supabase, mine), withLeaveNotes(supabase, team)]);
  const s = (attSettings as Record<string, unknown> | null) || {};

  const data: LeaveData = {
    balances: balances || [],
    types: types || [],
    mine: mineWithNotes,
    team: teamWithNotes,
    myPermissions: myPermissions || [],
    teamPermissions: teamPermissions || [],
    awayPermissions: awayPermissions || [],
    permissionMaxMinutesDay: Number(s.permission_max_minutes_day ?? 180),
    permissionMaxMinutesMonth: Number(s.permission_max_minutes_month ?? 360),
    // The same list attendance and pay use — what the sidebar shows is what is actually closed.
    holidays: (holidays || []).map((h) => ({ id: h.id, title: h.name, description: h.description, starts_at: `${h.day}T00:00:00+05:30`, ends_at: `${h.day}T23:59:59+05:30` })),
    tasks: tasks || [],
    canApproveLeave: !!approvePerm,
    canHr: !!hrPerm,
  };
  return <LeaveClient data={data} initialTab={sp.tab} />;
}
