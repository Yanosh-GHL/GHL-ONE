import { notFound } from "next/navigation";
import { getSession } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import { CompanyWizard, type EditCompany } from "@/components/platform/CompanyWizard";
import { PlatformError } from "@/components/platform/PlatformError";
import { canCreateCompany, type AdminInvite, type CompanyDetail } from "@/components/platform/lib";

export const metadata = { title: "Edit company · Platform" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Edit an onboarded company with the onboarding wizard itself (not a second form): the same steps,
 * filled in with what is saved now. Same gate as onboarding — platform owners only — and every write
 * is re-checked in Postgres (org_admin / platform_can_touch, platform_save_company_departments,
 * set_org_feature, platform_invite_company_admin).
 */
export default async function EditCompanyPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sessionCheck = getSession();
  sessionCheck.catch(() => {});
  const { id } = await params;
  const sp = await searchParams;
  const supabase = await createClient();

  const [{ data: isPlatformAdmin }, { data: platformRole }] = await Promise.all([supabase.rpc("is_platform_admin"), supabase.rpc("platform_role")]);
  await sessionCheck; // redirects if the account may not use the app
  if (!isPlatformAdmin || platformRole !== "platform_super_admin") notFound();
  if (!UUID.test(id)) notFound();
  if (!canCreateCompany((platformRole as string | null) ?? null)) {
    return <PlatformError title="Editing companies is restricted" message="Only a platform owner or an operations administrator can edit a company." />;
  }

  // One round trip for everything: the detail, the row's version stamp, and pending admin invites.
  const [detailRes, versionRes, invitesRes] = await Promise.all([
    supabase.rpc("platform_company", { p_org: id }),
    supabase.from("organizations").select("updated_at").eq("id", id).maybeSingle(),
    supabase.rpc("platform_company_admin_invites", { p_org: id }),
  ]);
  if (detailRes.error || !detailRes.data) {
    return <PlatformError title="This company could not be opened" message={detailRes.error?.message || "The company no longer exists."} />;
  }
  const detail = detailRes.data as unknown as CompanyDetail;

  const edit: EditCompany = {
    company: { ...detail.company, updated_at: versionRes.data?.updated_at ?? null },
    admins: detail.admins || [],
    invites: (invitesRes.data as AdminInvite[] | null) || [],
    departments: detail.departments || [],
    features: detail.features || [],
  };

  // Not keyed on the version: after a partly failed save the page refreshes with the new saved values
  // (so a retry compares against them) while the wizard keeps whatever the person has not saved yet.
  return <CompanyWizard companies={[]} edit={edit} initialStep={typeof sp.step === "string" ? sp.step : undefined} />;
}
