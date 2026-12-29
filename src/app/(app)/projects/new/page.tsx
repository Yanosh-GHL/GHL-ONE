import { redirect } from "next/navigation";
import { getSession } from "@/lib/session";
import { isManagerPlus } from "@/lib/utils";
import { createClient } from "@/lib/supabase/server";
import { PageHeader } from "@/components/ui";
import { NewProjectForm, type TemplateLite } from "@/components/projects/NewProjectForm";

export const metadata = { title: "New project" };

export default async function NewProjectPage() {
  // The session check runs alongside this page's first query instead of before it (it was one
  // extra round trip on every navigation); it is still awaited before anything is rendered.
  const sessionCheck = getSession();
  sessionCheck.catch(() => {});
  const supabase = await createClient();
  const { data: templates } = await supabase.from("project_templates").select("id,key,name,description,department_slug,tasks,milestones").order("name");
  const { profile } = await sessionCheck; // redirects if the account may not use the app
  if (!isManagerPlus(profile.role)) redirect("/projects");
  return (
    <div className="page">
      <PageHeader eyebrow="Projects" title="New project" subtitle="Start from a template and the tasks, dependencies and milestones are created for you." />
      <div className="max-w-[960px]"><NewProjectForm templates={(templates || []) as TemplateLite[]} /></div>
    </div>
  );
}
