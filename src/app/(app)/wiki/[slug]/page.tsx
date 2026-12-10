import { notFound } from "next/navigation";
import { getSession } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import { WikiPage, type WikiPageData } from "@/components/wiki/WikiPage";

export default async function WikiSlugPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  // The session check runs alongside this page's first query instead of before it (it was one
  // extra round trip on every navigation); it is still awaited before anything is rendered.
  const sessionCheck = getSession();
  sessionCheck.catch(() => {});
  const supabase = await createClient();
  const { data } = await supabase
    .from("wiki_pages")
    .select("*, author:profiles!wiki_pages_author_id_fkey(id,full_name,avatar_url,designation), department:departments!wiki_pages_department_id_fkey(id,name,color)")
    .eq("slug", slug)
    .maybeSingle();
  await sessionCheck; // redirects if the account may not use the app
  if (!data) notFound();
  const { data: siblings } = await supabase.from("wiki_pages").select("id,title,slug").eq("category", data.category).neq("id", data.id).order("title").limit(12);
  return <WikiPage page={data as unknown as WikiPageData} siblings={siblings || []} />;
}
