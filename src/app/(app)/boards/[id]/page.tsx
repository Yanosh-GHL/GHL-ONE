import { getSession } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import { RestrictedResource } from "@/components/access/RequestAccess";
import { BoardCanvas } from "@/components/board/BoardCanvas";

export const metadata = { title: "Board" };

export default async function BoardPage({ params }: { params: Promise<{ id: string }> }) {
  // The session check runs alongside this page's first query instead of before it (it was one
  // extra round trip on every navigation); it is still awaited before anything is rendered.
  const sessionCheck = getSession();
  sessionCheck.catch(() => {});
  const { id } = await params;
  const supabase = await createClient();
  const { data: board } = await supabase.from("boards").select("*").eq("id", id).maybeSingle();
  await sessionCheck; // redirects if the account may not use the app

  // RLS hides a board you cannot open, so "not found" and "no access" look the same here —
  // never a bare 404: offer Request access instead.
  if (!board) {
    return (
      <RestrictedResource
        kind="board"
        backHref="/boards"
        backLabel="All boards"
        resource_type="dataset"
        resource_id={id}
        resource_label="Whiteboard"
      />
    );
  }

  return <BoardCanvas boardId={board.id} roomId={board.room_id || undefined} initialBoard={board} />;
}
