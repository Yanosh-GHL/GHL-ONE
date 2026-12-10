import { notFound } from "next/navigation";
import { getSession } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import { TaskDetail, type TaskDetailData } from "@/components/tasks/TaskDetail";

export default async function TaskPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await createClient();

  // Everything keyed by the task id starts at once, together with the task itself and the
  // session check. This used to be three stages in a row — the task, then fourteen queries, then
  // the dependency tasks — repeated on every refresh. The dependency tasks now come back embedded
  // (RLS still applies to the embedded rows: a task the viewer cannot see arrives as null and is
  // dropped, exactly as the old separate .in() read returned only visible rows).
  type DepTask = TaskDetailData["blockedBy"][number];
  const [
    ,
    { data: task },
    { data: subtasks },
    { data: checklist },
    { data: comments },
    { data: history },
    { data: collaborators },
    { data: depsOut },
    { data: depsIn },
    { data: approvals },
    { data: files },
    { data: handoffs },
  ] = await Promise.all([
    getSession(),
    supabase.from("tasks").select("*").eq("id", id).maybeSingle(),
    supabase
      .from("tasks")
      .select("id,title,status,priority,due_date,start_date,assignee_id,owner_id,waiting_on,waiting_on_user_id,project_id,department_id,tags,created_at,parent_id,milestone_id")
      .eq("parent_id", id)
      .order("position")
      .order("created_at"),
    supabase.from("task_checklist").select("*").eq("task_id", id).order("position"),
    supabase.from("task_comments").select("*, author:profiles(id,full_name,avatar_url)").eq("task_id", id).order("created_at"),
    supabase.from("task_history").select("*").eq("task_id", id).order("created_at", { ascending: false }).limit(100),
    supabase.from("task_collaborators").select("user_id").eq("task_id", id),
    supabase.from("task_dependencies").select("depends_on_id, dep:tasks!task_dependencies_depends_on_id_fkey(id,title,status,assignee_id)").eq("task_id", id),
    supabase.from("task_dependencies").select("task_id, dep:tasks!task_dependencies_task_id_fkey(id,title,status,assignee_id)").eq("depends_on_id", id),
    supabase.from("approvals").select("id,title,status,approver_id,created_at,type").eq("task_id", id).order("created_at", { ascending: false }),
    supabase.from("files").select("*, file_versions(id,version,storage_path,size_bytes,mime_type,created_at)").eq("task_id", id).order("updated_at", { ascending: false }),
    supabase.from("handoffs").select("*").eq("task_id", id).order("created_at", { ascending: false }),
  ]);
  if (!task) notFound();

  // Only these four need fields of the task itself.
  const [{ data: project }, { data: sourceMessage }, { data: sourceMeeting }, { data: parent }] = await Promise.all([
    task.project_id ? supabase.from("projects").select("id,name,department_id").eq("id", task.project_id).maybeSingle() : Promise.resolve({ data: null }),
    task.source_message_id ? supabase.from("messages").select("id,channel_id,body").eq("id", task.source_message_id).maybeSingle() : Promise.resolve({ data: null }),
    task.source_meeting_id ? supabase.from("meetings").select("id,title").eq("id", task.source_meeting_id).maybeSingle() : Promise.resolve({ data: null }),
    task.parent_id ? supabase.from("tasks").select("id,title").eq("id", task.parent_id).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  const one = (d: unknown) => (Array.isArray(d) ? d[0] : d) as DepTask | null | undefined;

  const data: TaskDetailData = {
    task,
    project: project || null,
    parent: parent || null,
    subtasks: subtasks || [],
    checklist: checklist || [],
    comments: (comments || []).map((c) => ({ ...c, author: c.author || null })),
    history: history || [],
    collaborators: (collaborators || []).map((c) => c.user_id),
    blockedBy: (depsOut || []).map((d) => one(d.dep)).filter((t): t is DepTask => !!t),
    blocks: (depsIn || []).map((d) => one(d.dep)).filter((t): t is DepTask => !!t),
    approvals: approvals || [],
    files: (files || []).map((f) => ({ ...f, file_versions: f.file_versions || [] })),
    sourceMessage: sourceMessage || null,
    sourceMeeting: sourceMeeting || null,
    handoffs: (handoffs || []) as TaskDetailData["handoffs"],
  };

  return <TaskDetail data={data} />;
}
