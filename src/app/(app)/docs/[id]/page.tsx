import { notFound } from "next/navigation";
import { getSession } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import { LiveDocEditor, type DocComment } from "@/components/docs";
import type { LiveDoc } from "@/lib/live/types";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID_RE.test(id)) return { title: "Document" };
  const supabase = await createClient();
  const { data } = await supabase.from("live_docs").select("title").eq("id", id).maybeSingle();
  return { title: data ? `${data.title} · Live doc` : "Document" };
}

export default async function LiveDocPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  // The session check runs alongside this page's first query instead of before it (it was one
  // extra round trip on every navigation); it is still awaited before anything is rendered.
  const sessionCheck = getSession();
  sessionCheck.catch(() => {});
  const supabase = await createClient();

  // The comments need only the document id, so they load alongside the document (RLS returns none
  // for a document the viewer cannot open, and the page 404s exactly as before).
  const [{ data: doc }, { data: comments }] = await Promise.all([
    supabase.from("live_docs").select("*").eq("id", id).maybeSingle(),
    supabase.from("live_doc_comments").select("*").eq("doc_id", id).order("created_at", { ascending: true }).limit(300),
  ]);
  await sessionCheck; // redirects if the account may not use the app
  if (!doc) notFound();

  return <LiveDocEditor doc={doc as unknown as LiveDoc} initialComments={(comments || []) as unknown as DocComment[]} />;
}
