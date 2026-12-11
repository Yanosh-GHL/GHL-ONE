import { notFound } from "next/navigation";
import { getSession } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import { isManagerPlus } from "@/lib/utils";
import { FileDetail, type FileAudit } from "@/components/files/FileDetail";
import { FILE_DETAIL_SELECT, type FileDetailItem } from "@/components/files/types";
import { RestrictedResource } from "@/components/access/RequestAccess";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function FilePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  const supabase = await createClient();
  // Session, file and its history in ONE round trip instead of three in a row. The history is
  // still shown only to managers (below); RLS decides what audit rows anybody can read at all.
  const [session, { data }, { data: logs }] = await Promise.all([
    getSession(),
    supabase.from("files").select(FILE_DETAIL_SELECT).eq("id", id).maybeSingle(),
    supabase
      .from("audit_logs")
      // No embed of the actor: 0044 dropped audit_logs' foreign key to profiles, so the old
      // `profiles!audit_logs_actor_id_fkey` embed failed and the file's history was always empty.
      .select("id,action,summary,created_at,actor_id,actor_label,new_value")
      .eq("entity_type", "file")
      .eq("entity_id", id)
      .order("created_at", { ascending: false })
      .limit(50),
  ]);
  // RLS hides files the viewer may not open — offer "Request access" instead of a dead end.
  if (!data) return <RestrictedResource kind="file" backHref="/files" backLabel="All files" resource_type="file" resource_id={id} resource_label={`File ${id.slice(0, 8)}`} />;
  const file = data as unknown as FileDetailItem;
  file.versions.sort((a, b) => b.version - a.version);

  let audit: FileAudit[] = [];
  if (isManagerPlus(session.profile.role)) {
    const raw = logs || [];
    const ids = [...new Set(raw.map((l) => l.actor_id).filter((v): v is string => !!v))];
    const { data: people } = ids.length
      ? await supabase.from("profiles").select("id,full_name,avatar_url").in("id", ids)
      : { data: [] };
    const byId = new Map((people || []).map((p) => [p.id, p]));
    audit = raw.map(({ actor_id, actor_label, ...l }) => {
      const p = actor_id ? byId.get(actor_id) : undefined;
      const name = p?.full_name || actor_label;
      return { ...l, actor: actor_id && name ? { id: actor_id, full_name: name, avatar_url: p?.avatar_url ?? null } : null };
    });
  }

  return <FileDetail file={file} audit={audit} />;
}
