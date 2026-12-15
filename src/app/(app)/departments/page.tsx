import { getSession } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import { isCompanySuperAdmin } from "@/lib/permissions";
import type { DepartmentHealth } from "@/components/departments/DepartmentCard";
import { DepartmentsManager } from "@/components/departments/DepartmentsManager";

export const metadata = { title: "Departments" };

export default async function DepartmentsPage() {
  // The session check runs alongside this page's first query instead of before it (it was one
  // extra round trip on every navigation); it is still awaited before anything is rendered.
  const sessionCheck = getSession();
  sessionCheck.catch(() => {});
  const supabase = await createClient();
  const [{ data: health }, { data: departments }, canManage] = await Promise.all([
    supabase.rpc("department_health"),
    supabase.from("departments").select("*").order("position"),
    isCompanySuperAdmin(),
  ]);
  await sessionCheck; // redirects if the account may not use the app
  const meta = new Map((departments || []).map((d) => [d.id, d]));
  const rows: DepartmentHealth[] = (health || []).map((h) => ({ ...h, head_id: meta.get(h.department_id)?.head_id || null, description: meta.get(h.department_id)?.description || null }));
  const totals = rows.reduce((a, r) => ({ people: a.people + r.people, open: a.open + r.open_tasks, overdue: a.overdue + r.overdue }), { people: 0, open: 0, overdue: 0 });

  return (
    <DepartmentsManager
      rows={rows}
      departments={departments || []}
      canManage={canManage}
      subtitle={`${rows.length} departments · ${totals.people} people · ${totals.open} open tasks${totals.overdue ? ` · ${totals.overdue} overdue` : ""}`}
    />
  );
}
