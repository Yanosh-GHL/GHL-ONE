"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft, ArrowRight, Building2, Check, CheckCircle2, Copy, Crown, FileStack, MailPlus, GripVertical, Layers, Palette, Plus, Rocket, Save, ShieldCheck, Sparkles, Trash2, UserCog, X,
} from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Button, Card, Field, Input, Pill, Select, Spinner, Textarea, useToast } from "@/components/ui";
import { Switch } from "@/components/admin/AdminBits";
import type { Json, TablesUpdate } from "@/lib/database.types";
import { cn, humanize, slugify } from "@/lib/utils";
import { rpcError, STATUS_HINT, STATUS_LABEL, STATUS_TONE, type AdminInvite, type CompanyAdmin, type CompanyDept, type FeatureRow, type OrgRecord } from "./lib";
import { CompanyBadge } from "./CompanyBadge";
import { CompanyLogoField, uploadCompanyLogo } from "./CompanyLogo";
import { saveErrorMessage } from "@/lib/saveErrors";

type TemplateRow = { key: string; name: string; industry: string | null; description: string | null; config: Json };
type FeatureCatalogue = { key: string; label: string; category: string; description: string | null; default_enabled: boolean; position: number };
/** `id` set = a department that already exists (edit mode): it can be renamed, never removed here. */
type Dept = { name: string; slug: string; color: string; id?: string; people?: number };

/** Everything the edit mode needs about an existing company, loaded by /platform/<id>/edit. */
export type EditCompany = {
  company: OrgRecord & { updated_at: string | null };
  admins: CompanyAdmin[];
  invites: AdminInvite[];
  departments: CompanyDept[];
  features: FeatureRow[];
};

/* The organisation columns the wizard edits. Compared field by field so a save writes only what
   actually changed — a field nobody touched is never rewritten. */
type OrgFields = {
  name: string; industry: string; country: string; timezone: string; email_domain: string;
  logo_url: string; accent_color: string; welcome_message: string; mfa_required: boolean;
  restrict_to_domain: boolean; retention_days: string;
};
const ORG_FIELD_LABEL: Record<keyof OrgFields, string> = {
  name: "Company name", industry: "Industry", country: "Country", timezone: "Time zone", email_domain: "Email domain",
  logo_url: "Logo", accent_color: "Accent colour", welcome_message: "Welcome message", mfa_required: "Two-step sign-in",
  restrict_to_domain: "Domain restriction", retention_days: "Data retention",
};
function orgFieldsOf(c: OrgRecord): OrgFields {
  return {
    name: c.name || "", industry: c.industry || "", country: c.country || "", timezone: c.timezone || "Asia/Kolkata",
    email_domain: c.email_domain || "", logo_url: c.logo_url || "", accent_color: c.accent_color || "#1e3a8a",
    welcome_message: c.welcome_message || "", mfa_required: !!c.mfa_required, restrict_to_domain: !!c.restrict_to_domain,
    retention_days: c.retention_days == null ? "" : String(c.retention_days),
  };
}
function showValue(k: keyof OrgFields, v: string | boolean) {
  if (typeof v === "boolean") return k === "mfa_required" ? (v ? "required" : "optional") : v ? "on" : "off";
  if (k === "logo_url") return v ? "new logo" : "none";
  if (k === "retention_days") return v ? `${v} days` : "no limit";
  return v || "—";
}

const STEPS = ["details", "admin", "source", "departments", "features", "branding", "security", "review"] as const;
type Step = (typeof STEPS)[number];
const STEP_LABEL: Record<Step, string> = {
  details: "Company", admin: "Primary admin", source: "Starting point", departments: "Departments",
  features: "Features", branding: "Branding", security: "Security", review: "Review",
};

const COUNTRIES = ["India", "United Arab Emirates", "Singapore", "United Kingdom", "United States"];
const TIMEZONES = ["Asia/Kolkata", "Asia/Dubai", "Asia/Singapore", "Europe/London", "America/New_York", "UTC"];
const START_STATUSES = ["onboarding", "trial", "active"];
const PALETTE = ["#0f172a", "#1e3a8a", "#0891b2", "#16a34a", "#9333ea", "#ea580c", "#e11d48", "#475569"];

function deptsFromConfig(config: Json): Dept[] {
  if (config && typeof config === "object" && !Array.isArray(config)) {
    const raw = (config as Record<string, Json>).departments;
    if (Array.isArray(raw)) {
      return raw
        .map((d) => (d && typeof d === "object" && !Array.isArray(d) ? (d as Record<string, Json>) : null))
        .filter(Boolean)
        .map((d) => ({ name: String(d!.name || ""), slug: String(d!.slug || slugify(String(d!.name || ""))), color: String(d!.color || "#64748b") }))
        .filter((d) => d.name);
    }
  }
  return [];
}

function featuresFromConfig(config: Json): Record<string, boolean> {
  if (config && typeof config === "object" && !Array.isArray(config)) {
    const raw = (config as Record<string, Json>).features;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return Object.fromEntries(Object.entries(raw as Record<string, Json>).map(([k, v]) => [k, v === true || v === "true"]));
    }
  }
  return {};
}

/** Onboard a company (§13, §14, §167). Nine deliberate steps, nothing guessed on the customer's behalf. */
export function CompanyWizard({ companies, edit, initialStep }: { companies: { org_id: string; name: string }[]; edit?: EditCompany; initialStep?: string }) {
  const router = useRouter();
  const toast = useToast();
  const isEdit = !!edit;
  // Editing skips "Starting point": applying a template to an existing company would replace its departments.
  const steps = React.useMemo<Step[]>(() => (isEdit ? STEPS.filter((s) => s !== "source") : [...STEPS]), [isEdit]);
  const original = React.useMemo(() => (edit ? orgFieldsOf(edit.company) : null), [edit]);
  const [step, setStep] = React.useState<Step>(() => (initialStep && (steps as string[]).includes(initialStep) ? (initialStep as Step) : "details"));
  const [templates, setTemplates] = React.useState<TemplateRow[] | null>(null);
  const [catalogue, setCatalogue] = React.useState<FeatureCatalogue[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<{ id: string; name: string; code: string; slug: string } | null>(null);

  const [name, setName] = React.useState(original?.name ?? "");
  /* null = the slug still follows the name; a string = the operator typed their own. Derived rather
     than synced by an effect, so the two fields cannot disagree mid-render. */
  const [slugEdit, setSlugEdit] = React.useState<string | null>(null);
  const [industry, setIndustry] = React.useState(original?.industry ?? "");
  const [country, setCountry] = React.useState(original ? original.country : "India");
  const [timezone, setTimezone] = React.useState(original?.timezone ?? "Asia/Kolkata");
  const [emailDomain, setEmailDomain] = React.useState(original?.email_domain ?? "");
  const [startStatus, setStartStatus] = React.useState("onboarding");
  const [adminEmail, setAdminEmail] = React.useState("");
  const [adminName, setAdminName] = React.useState("");
  const [source, setSource] = React.useState<{ kind: "template" | "clone" | "blank"; key?: string; org?: string }>({ kind: "template", key: "generic" });
  const [depts, setDepts] = React.useState<Dept[]>(() =>
    (edit?.departments || []).map((d) => ({ id: d.id, name: d.name, slug: "", color: "#64748b", people: d.people }))
  );
  const originalFeatures = React.useMemo(() => Object.fromEntries((edit?.features || []).map((f) => [f.key, !!f.enabled])), [edit]);
  const [features, setFeatures] = React.useState<Record<string, boolean>>(originalFeatures);
  const [dirtyFeatures, setDirtyFeatures] = React.useState<Set<string>>(new Set());
  const [logoUrl, setLogoUrl] = React.useState(original?.logo_url ?? "");
  // A company that does not exist yet has no folder to upload into, so the chosen file is held
  // here and uploaded right after `create_company` returns the new id.
  const [logoFile, setLogoFile] = React.useState<File | null>(null);
  const logoPreview = React.useMemo(() => (logoFile ? URL.createObjectURL(logoFile) : null), [logoFile]);
  React.useEffect(() => () => { if (logoPreview) URL.revokeObjectURL(logoPreview); }, [logoPreview]);
  const [accent, setAccent] = React.useState(original?.accent_color ?? "#1e3a8a");
  const [welcome, setWelcome] = React.useState(original?.welcome_message ?? "");
  const [mfa, setMfa] = React.useState(original?.mfa_required ?? false);
  const [restrictDomain, setRestrictDomain] = React.useState(original?.restrict_to_domain ?? false);
  const [retention, setRetention] = React.useState(original?.retention_days ?? "");
  const [loadingSource, setLoadingSource] = React.useState(false);

  const slug = slugEdit ?? slugify(name);

  React.useEffect(() => {
    const supabase = createClient();
    Promise.all([
      supabase.from("company_templates").select("key,name,industry,description,config").order("key"),
      supabase.from("platform_features").select("key,label,category,description,default_enabled,position").eq("deprecated", false).order("position"),
    ]).then(([t, f]) => {
      const rows = (t.data || []) as TemplateRow[];
      setTemplates(rows);
      const cat = (f.data || []) as FeatureCatalogue[];
      setCatalogue(cat);
      // Editing starts from what the company has now; creating starts from the platform defaults.
      if (!isEdit) setFeatures(Object.fromEntries(cat.map((x) => [x.key, x.default_enabled])));
    });
  }, [isEdit]);

  /** Applying a starting point replaces the department list and the feature defaults. */
  async function applySource(next: { kind: "template" | "clone" | "blank"; key?: string; org?: string }) {
    setSource(next);
    if (next.kind === "blank") {
      setDepts([]);
      return;
    }
    if (next.kind === "template") {
      const t = (templates || []).find((x) => x.key === next.key);
      setDepts(deptsFromConfig(t?.config ?? null));
      const f = featuresFromConfig(t?.config ?? null);
      setFeatures((s) => ({ ...s, ...f }));
      if (t?.industry && !industry) setIndustry(t.industry);
      return;
    }
    if (next.kind === "clone" && next.org) {
      setLoadingSource(true);
      const { data, error } = await createClient().rpc("platform_company", { p_org: next.org });
      setLoadingSource(false);
      if (error) {
        toast.push(rpcError(error.message), "danger");
        return;
      }
      const payload = data as unknown as { departments?: { name: string }[] } | null;
      setDepts((payload?.departments || []).map((d) => ({ name: d.name, slug: slugify(d.name), color: "#64748b" })));
    }
  }

  const idx = steps.indexOf(step);
  const canNext =
    step === "details" ? name.trim().length >= 2 :
    step === "admin" ? adminEmail.trim() === "" || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(adminEmail.trim()) :
    step === "source" ? source.kind !== "clone" || !!source.org :
    true;

  function toggleFeature(key: string, on: boolean) {
    setFeatures((s) => ({ ...s, [key]: on }));
    setDirtyFeatures((s) => new Set(s).add(key));
  }

  /* ------------------------------------------------------- Edit: what changed */
  const current: OrgFields = {
    name: name.trim(), industry: industry.trim(), country, timezone, email_domain: emailDomain.trim().toLowerCase(),
    logo_url: logoUrl.trim(), accent_color: accent, welcome_message: welcome.trim(), mfa_required: mfa,
    restrict_to_domain: restrictDomain && !!emailDomain.trim(), retention_days: retention.trim(),
  };
  const orgChanges = original ? (Object.keys(current) as (keyof OrgFields)[]).filter((k) => current[k] !== original[k]) : [];
  const originalDeptName = React.useMemo(() => new Map((edit?.departments || []).map((d) => [d.id, d.name])), [edit]);
  const renamedDepts = depts.filter((d) => d.id && d.name.trim() && d.name.trim() !== originalDeptName.get(d.id));
  const addedDepts = depts.filter((d) => !d.id && d.name.trim());
  const blankExisting = depts.some((d) => d.id && !d.name.trim());
  const featureChanges = isEdit ? [...dirtyFeatures].filter((k) => !!features[k] !== !!originalFeatures[k]) : [];
  const validAdminEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(adminEmail.trim());
  const inviteAdmin = isEdit && validAdminEmail;
  const editDirty = orgChanges.length > 0 || renamedDepts.length > 0 || addedDepts.length > 0 || featureChanges.length > 0 || inviteAdmin;

  /* Leaving with unsaved edits asks first (browser close / reload). */
  React.useEffect(() => {
    if (!isEdit || !editDirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [isEdit, editDirty]);

  async function saveEdit() {
    if (!edit || !original) return;
    if (current.name.length < 2) { setStep("details"); toast.push("The company needs a name.", "danger"); return; }
    if (blankExisting) { setStep("departments"); toast.push("A department name cannot be empty — type its name back.", "danger"); return; }
    setBusy(true);
    const saved: string[] = [];
    try {
      const supabase = createClient();
      const orgId = edit.company.id;

      // 1. The company's own fields — only the changed ones, and only if nobody saved in between.
      if (orgChanges.length) {
        const patch: TablesUpdate<"organizations"> = { updated_at: new Date().toISOString() };
        for (const k of orgChanges) {
          if (k === "mfa_required") patch.mfa_required = current.mfa_required;
          else if (k === "restrict_to_domain") patch.restrict_to_domain = current.restrict_to_domain;
          else if (k === "retention_days") patch.retention_days = current.retention_days ? Number(current.retention_days) : null;
          else if (k === "name") patch.name = current.name;
          else if (k === "timezone") patch.timezone = current.timezone;
          else patch[k] = current[k] || null;
        }
        let q = supabase.from("organizations").update(patch).eq("id", orgId);
        q = edit.company.updated_at ? q.eq("updated_at", edit.company.updated_at) : q.is("updated_at", null);
        const { data: row, error } = await q.select("id").maybeSingle();
        if (error) { toast.push(saveErrorMessage(rpcError(error.message)), "danger"); return; }
        if (!row) {
          // Zero rows: either someone else saved first, or RLS refused. Tell them which.
          const { data: now } = await supabase.from("organizations").select("updated_at").eq("id", orgId).maybeSingle();
          toast.push(
            now && now.updated_at !== edit.company.updated_at
              ? "Someone else changed this company after you opened it. Nothing was saved — reload the page to see their changes, then make yours again."
              : "Nothing was saved — you don't have permission to change this company.",
            "danger"
          );
          return;
        }
        saved.push("company details");
      }

      // 2. Departments: renames and additions only (the function never removes one).
      if (renamedDepts.length || addedDepts.length) {
        const { error } = await supabase.rpc("platform_save_company_departments", {
          p_org: orgId,
          p_departments: [...renamedDepts, ...addedDepts].map((d) => ({ id: d.id || null, name: d.name.trim(), color: d.id ? null : d.color })) as unknown as Json,
          p_reason: "Edited from Edit company",
        });
        if (error) throw new Error(`Departments were not saved: ${rpcError(error.message)}`);
        saved.push("departments");
      }

      // 3. Features the operator actually switched.
      for (const key of featureChanges) {
        const { error } = await supabase.rpc("set_org_feature", { p_org: orgId, p_key: key, p_enabled: !!features[key] });
        if (error) throw new Error(`The feature "${catalogue.find((f) => f.key === key)?.label || key}" was not changed: ${rpcError(error.message)}`);
      }
      if (featureChanges.length) saved.push("features");

      // 4. A missing administrator, invited.
      if (inviteAdmin) {
        const { error } = await supabase.rpc("platform_invite_company_admin", {
          p_org: orgId, p_email: adminEmail.trim(), p_name: adminName.trim() || undefined, p_reason: "Invited while editing the company",
        });
        if (error) throw new Error(`The administrator was not invited: ${rpcError(error.message)}`);
        saved.push("administrator invite");
      }

      toast.push(saved.length ? `Saved: ${saved.join(", ")}` : "Nothing to save", "success");
      router.push(`/platform/${orgId}`);
      router.refresh();
    } catch (err) {
      const msg = saveErrorMessage(err instanceof Error ? err.message : String(err));
      toast.push(saved.length ? `${msg} (Already saved: ${saved.join(", ")}.)` : msg, "danger");
      router.refresh(); // pick up what did save, so a retry compares against the new state
    } finally {
      setBusy(false);
    }
  }

  async function create() {
    setBusy(true);
    try {
      await createInner();
    } catch (err) {
      toast.push(saveErrorMessage(err instanceof Error ? err.message : String(err)), "danger");
    } finally {
      setBusy(false);
    }
  }

  async function createInner() {
    const supabase = createClient();
    const { data: newId, error } = await supabase.rpc("create_company", {
      p_name: name.trim(),
      p_slug: slug.trim() || undefined,
      p_template: source.kind === "template" ? source.key || "generic" : "generic",
      p_admin_email: adminEmail.trim() || undefined,
      p_admin_name: adminName.trim() || undefined,
      p_industry: industry.trim() || undefined,
      p_country: country || undefined,
      p_timezone: timezone,
      p_email_domain: emailDomain.trim().toLowerCase() || undefined,
      p_departments: depts.length ? (depts as unknown as Json) : undefined,
      p_status: startStatus,
      p_clone_from: source.kind === "clone" ? source.org : undefined,
    });
    if (error || !newId) {
      toast.push(rpcError(error?.message), "danger");
      return;
    }
    const orgId = newId as string;

    let finalLogo = logoUrl.trim() || null;
    if (logoFile) {
      const up = await uploadCompanyLogo(orgId, logoFile);
      if (up.url) finalLogo = up.url;
      else toast.push(`The company was created, but the logo was not uploaded (${up.error}). Add it from the company's Configuration tab.`, "danger");
    }

    // Branding + security baseline are plain column writes on the new tenant.
    await supabase
      .from("organizations")
      .update({
        logo_url: finalLogo,
        accent_color: accent || null,
        welcome_message: welcome.trim() || null,
        mfa_required: mfa,
        restrict_to_domain: restrictDomain,
        retention_days: retention ? Number(retention) : null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", orgId);

    // Only the features the operator actually decided on — everything else keeps the platform default.
    for (const key of dirtyFeatures) {
      await supabase.rpc("set_org_feature", { p_org: orgId, p_key: key, p_enabled: !!features[key] });
    }

    const { data: org } = await supabase.from("organizations").select("tenant_code,slug,name").eq("id", orgId).maybeSingle();
    setResult({ id: orgId, name: org?.name || name.trim(), code: org?.tenant_code || "—", slug: org?.slug || slug });
  }

  /* --------------------------------------------------------------- Success */
  React.useEffect(() => {
    if (!result) return;
    const t = setTimeout(() => router.push(`/platform/${result.id}?created=1`), 6000);
    return () => clearTimeout(t);
  }, [result, router]);

  if (result) {
    return (
      <div className="page [&>*]:max-w-[960px]">
        <Card className="p-[var(--s5)] text-center">
          <div className="w-14 h-14 rounded-full tone-success flex items-center justify-center mx-auto">
            <CheckCircle2 size={28} />
          </div>
          <h1 className="h1 mt-[var(--s3)]">{result.name} is created</h1>
          <p className="text-sm text-muted mt-1">Its onboarding checklist is ready. Nothing from any other company can reach it.</p>
          <div className="grid grid-cols-2 gap-[var(--s2)] mt-[var(--s4)] max-w-sm mx-auto">
            <div className="card px-3 py-2.5">
              <div className="eyebrow">Tenant code</div>
              <div className="text-lg font-semibold font-mono mt-0.5">{result.code}</div>
            </div>
            <div className="card px-3 py-2.5">
              <div className="eyebrow">Slug</div>
              <div className="text-lg font-semibold font-mono mt-0.5 truncate">{result.slug}</div>
            </div>
          </div>
          <div className="flex items-center justify-center gap-2 mt-[var(--s4)]">
            <Link href="/platform" className="btn btn-secondary">
              All companies
            </Link>
            <Link href={`/platform/${result.id}?created=1`} className="btn btn-primary">
              Open {result.name} <ArrowRight size={15} />
            </Link>
          </div>
          <p className="text-[11px] text-muted mt-[var(--s3)]">Taking you to the company page…</p>
        </Card>
      </div>
    );
  }

  /* ------------------------------------------------------------------ Form */
  return (
    <div className="page [&>*]:max-w-[960px]">
      <Link href={edit ? `/platform/${edit.company.id}` : "/platform"} className="inline-flex items-center gap-1.5 text-sm text-muted hover:text-[var(--fg)] mb-[var(--s3)]">
        <ArrowLeft size={15} /> {edit ? edit.company.name : "Command Center"}
      </Link>
      {edit ? (
        <>
          <h1 className="h1 flex items-center gap-2.5 flex-wrap">
            <CompanyBadge name={name || edit.company.name} logoUrl={logoUrl || null} accent={accent} size="lg" /> Edit company
          </h1>
          <p className="text-sm text-muted mt-1">
            The same steps as onboarding, filled in with what is saved now. Jump to any step, change what you need and save — anything you do not touch stays exactly as it is.
          </p>
        </>
      ) : (
        <>
          <h1 className="h1 flex items-center gap-2">
            <Building2 size={22} className="text-[var(--brand)]" /> Onboard a company
          </h1>
          <p className="text-sm text-muted mt-1">A new tenant with its own people, data and rules. Nothing is shared with any existing company.</p>
        </>
      )}

      {/* Stepper */}
      <div className="flex items-center gap-1 overflow-x-auto no-scrollbar my-[var(--s4)] pb-1">
        {steps.map((s, i) => (
          <button
            key={s}
            type="button"
            onClick={() => (isEdit || i <= idx) && setStep(s)}
            disabled={!isEdit && i > idx}
            className={cn(
              "shrink-0 inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full text-xs whitespace-nowrap transition-colors",
              i === idx ? "tone-brand font-semibold" : isEdit ? "tone-neutral hover:opacity-80" : i < idx ? "tone-success" : "tone-neutral opacity-60"
            )}
          >
            {!isEdit && i < idx ? <Check size={12} /> : <span className="w-4 text-center num">{i + 1}</span>}
            {STEP_LABEL[s]}
          </button>
        ))}
      </div>

      <Card className="p-[var(--s4)] min-w-0">
        {step === "details" && (
          <div className="space-y-[var(--s3)]">
            <SectionTitle icon={<Building2 size={14} />} title="Company details" hint="The name people will see when they sign in." />
            <Field label="Company name">
              <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme Industries Private Limited" />
            </Field>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-[var(--s3)]">
              {edit ? (
                <Field label="Slug" hint="Used in links, so it stays as created.">
                  <Input value={edit.company.slug || ""} disabled readOnly />
                </Field>
              ) : (
                <Field label="Slug" hint="Used in links. Generated from the name; a duplicate gets a suffix automatically.">
                  <Input value={slug} onChange={(e) => setSlugEdit(slugify(e.target.value))} placeholder="acme" />
                </Field>
              )}
              <Field label="Industry">
                <Input value={industry} onChange={(e) => setIndustry(e.target.value)} placeholder="Manufacturing" />
              </Field>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-[var(--s3)]">
              <Field label="Country">
                <Select value={country} onChange={(e) => setCountry(e.target.value)}>
                  {country && !COUNTRIES.includes(country) && <option>{country}</option>}
                  {COUNTRIES.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </Select>
              </Field>
              <Field label="Time zone">
                <Select value={timezone} onChange={(e) => setTimezone(e.target.value)}>
                  {timezone && !TIMEZONES.includes(timezone) && <option>{timezone}</option>}
                  {TIMEZONES.map((t) => (
                    <option key={t}>{t}</option>
                  ))}
                </Select>
              </Field>
            </div>
            <Field label="Email domain (optional)" hint="People with this domain are routed here when they sign in.">
              <Input value={emailDomain} onChange={(e) => setEmailDomain(e.target.value)} placeholder="acme.com" />
            </Field>
            {edit ? (
              <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
                <span>Status</span>
                <Pill tone={STATUS_TONE[edit.company.status] || "tone-neutral"}>{STATUS_LABEL[edit.company.status] || edit.company.status}</Pill>
                <span>— changed from the company page (Activate, Suspend…), where the go-live checks run.</span>
              </div>
            ) : (
              <Field label="Start as" hint={STATUS_HINT[startStatus]}>
                <Select value={startStatus} onChange={(e) => setStartStatus(e.target.value)}>
                  {START_STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {STATUS_LABEL[s]}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
          </div>
        )}

        {step === "admin" && (
          <div className="space-y-[var(--s3)]">
            <SectionTitle icon={<UserCog size={14} />} title={edit ? "Administrators" : "Primary administrator"} hint={edit ? "Who runs this company now, and anyone still to sign up. Invite one here if it was missed." : "The one person who runs this company. They get an invitation as super admin."} />
            {edit && (
              <div className="space-y-1.5">
                {edit.admins.length === 0 && edit.invites.length === 0 && (
                  <div className="rounded-[var(--radius-sm)] tone-warn px-3 py-2 text-[12px]">This company has no administrator yet — it cannot go live until it has one.</div>
                )}
                {edit.admins.map((a) => (
                  <div key={a.id} className="flex items-center gap-2 text-sm min-w-0">
                    <Crown size={13} className="text-warn shrink-0" />
                    <span className="truncate">{a.name || a.email}</span>
                    {a.email && a.name && <span className="text-[11px] text-muted truncate">{a.email}</span>}
                  </div>
                ))}
                {edit.invites.map((i) => (
                  <div key={i.id} className="flex items-center gap-2 text-sm min-w-0">
                    <MailPlus size={13} className="text-[var(--info)] shrink-0" />
                    <span className="truncate">{i.name || i.email}</span>
                    <Pill tone="tone-info">Invited · not signed up yet</Pill>
                  </div>
                ))}
                <div className="eyebrow pt-[var(--s2)]">Invite another administrator (optional)</div>
              </div>
            )}
            <Field label="Their email">
              <Input value={adminEmail} onChange={(e) => setAdminEmail(e.target.value)} placeholder="founder@acme.com" />
            </Field>
            <Field label="Their name">
              <Input value={adminName} onChange={(e) => setAdminName(e.target.value)} placeholder="Priya Raman" />
            </Field>
            <p className="text-[12px] text-muted">
              {edit
                ? "They are invited as this company's Super Admin when you save. Nothing is emailed — send them the sign-up steps from the company's Admins tab."
                : "You can skip this and invite them later — but the company cannot go live without an active administrator, and it will show as a blocker until then."}
            </p>
          </div>
        )}

        {step === "source" && (
          <div className="space-y-[var(--s3)]">
            <SectionTitle icon={<FileStack size={14} />} title="Starting point" hint="A template, a copy of another company's structure, or a blank slate." />
            {templates === null ? (
              <div className="flex items-center gap-2 text-sm text-muted">
                <Spinner /> Loading templates…
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-[var(--s2)]">
                {templates.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    onClick={() => applySource({ kind: "template", key: t.key })}
                    className={cn("card p-3 text-left min-w-0", source.kind === "template" && source.key === t.key ? "border-[var(--brand-2)]" : "card-hover")}
                  >
                    <div className="text-sm font-medium truncate">{t.name}</div>
                    <div className="text-[11px] text-muted mt-0.5">{t.description}</div>
                    <div className="text-[11px] text-muted mt-1">{deptsFromConfig(t.config).length} departments</div>
                  </button>
                ))}
                <button type="button" onClick={() => applySource({ kind: "blank" })} className={cn("card p-3 text-left min-w-0", source.kind === "blank" ? "border-[var(--brand-2)]" : "card-hover")}>
                  <div className="text-sm font-medium">Blank</div>
                  <div className="text-[11px] text-muted mt-0.5">No departments, no assumptions. Build it by hand.</div>
                </button>
              </div>
            )}

            {companies.length > 0 && (
              <div className="pt-[var(--s3)] border-t">
                <Field label="Or copy the structure of an existing company" hint="Departments only — never employees, messages, files or anything confidential.">
                  <div className="flex gap-2">
                    <Select value={source.kind === "clone" ? source.org || "" : ""} onChange={(e) => applySource({ kind: "clone", org: e.target.value })}>
                      <option value="">Select a company…</option>
                      {companies.map((c) => (
                        <option key={c.org_id} value={c.org_id}>
                          {c.name}
                        </option>
                      ))}
                    </Select>
                    {loadingSource && <Spinner className="self-center" />}
                  </div>
                </Field>
                {source.kind === "clone" && (
                  <Pill tone="tone-info" className="mt-2">
                    <Copy size={11} /> Copying structure from {companies.find((c) => c.org_id === source.org)?.name}
                  </Pill>
                )}
              </div>
            )}
          </div>
        )}

        {step === "departments" && (
          <div className="space-y-[var(--s3)]">
            <SectionTitle
              icon={<Layers size={14} />}
              title="Departments"
              hint={edit ? "Rename an existing department or add new ones; each new one gets its own channel. Removing a department is done inside the company." : "Each one gets its own channel. They can be changed later inside the company."}
            />
            {depts.length === 0 && <p className="text-sm text-muted">No departments yet. Add the ones this company actually has — you can also do it later.</p>}
            <div className="space-y-1.5">
              {depts.map((d, i) => (
                <div key={d.id || `new-${i}`} className="flex items-center gap-2">
                  <GripVertical size={14} className="text-muted shrink-0" />
                  <Input
                    value={d.name}
                    onChange={(e) => setDepts((s) => s.map((x, j) => (j === i ? { ...x, name: e.target.value, slug: slugify(e.target.value) } : x)))}
                    className="h-9"
                  />
                  {d.id ? (
                    <Pill tone={d.people ? "tone-neutral" : "tone-warn"} className="shrink-0">
                      {d.people || 0} {d.people === 1 ? "person" : "people"}
                    </Pill>
                  ) : (
                    <>
                      <input
                        type="color"
                        value={/^#[0-9a-f]{6}$/i.test(d.color) ? d.color : "#64748b"}
                        onChange={(e) => setDepts((s) => s.map((x, j) => (j === i ? { ...x, color: e.target.value } : x)))}
                        className="w-9 h-9 rounded-[var(--radius-sm)] border cursor-pointer shrink-0 bg-[var(--bg-elev)]"
                        aria-label={`Colour for ${d.name}`}
                      />
                      <Button size="sm" variant="ghost" icon aria-label="Remove" onClick={() => setDepts((s) => s.filter((_, j) => j !== i))}>
                        <Trash2 size={14} />
                      </Button>
                    </>
                  )}
                </div>
              ))}
            </div>
            <div className="flex flex-wrap gap-1.5">
              <Button size="sm" variant="secondary" onClick={() => setDepts((s) => [...s, { name: "", slug: "", color: PALETTE[s.length % PALETTE.length] }])}>
                <Plus size={14} /> Add department
              </Button>
              {!isEdit && depts.length > 0 && (
                <Button size="sm" variant="ghost" onClick={() => setDepts([])}>
                  <X size={14} /> Clear all
                </Button>
              )}
            </div>
          </div>
        )}

        {step === "features" && (
          <div className="space-y-[var(--s3)]">
            <SectionTitle icon={<Sparkles size={14} />} title="Features" hint="What this company gets on day one. Every one of these can be changed afterwards." />
            {["core", "work", "communication", "intelligence", "people", "platform"].map((cat) => {
              const list = catalogue.filter((f) => f.category === cat);
              if (!list.length) return null;
              return (
                <div key={cat}>
                  <div className="eyebrow mb-1.5">{humanize(cat)}</div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                    {list.map((f) => (
                      <label key={f.key} className="flex items-start gap-2.5 p-2 rounded-[var(--radius-sm)] row-hover cursor-pointer min-w-0">
                        <span className="mt-0.5">
                          <Switch on={!!features[f.key]} onChange={(v) => toggleFeature(f.key, v)} size="sm" />
                        </span>
                        <span className="min-w-0">
                          <span className="block text-sm">{f.label}</span>
                          <span className="block text-[11px] text-muted">{f.description}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {step === "branding" && (
          <div className="space-y-[var(--s3)]">
            <SectionTitle icon={<Palette size={14} />} title="Branding" hint="How this company recognises itself inside GHL ONE." />
            <Field label="Logo">
              <CompanyLogoField orgId={edit?.company.id} value={logoFile ? "" : logoUrl} onChange={setLogoUrl} onFile={setLogoFile} name={name} accent={accent} />
            </Field>
            {!logoFile && (
              <Field label="…or logo address" hint="Optional. A direct link to an image file (ending in .png, .jpg or .webp), not a website.">
                <Input value={logoUrl} onChange={(e) => setLogoUrl(e.target.value)} placeholder="https://…/logo.png" />
              </Field>
            )}
            <Field label="Accent colour">
              <div className="flex flex-wrap items-center gap-1.5">
                {PALETTE.map((c) => (
                  <button key={c} type="button" onClick={() => setAccent(c)} className={cn("w-7 h-7 rounded-full border-2", accent === c ? "border-[var(--fg)]" : "border-transparent")} style={{ background: c }} aria-label={c} />
                ))}
                <input type="color" value={accent} onChange={(e) => setAccent(e.target.value)} className="w-9 h-9 rounded-[var(--radius-sm)] border cursor-pointer bg-[var(--bg-elev)]" aria-label="Custom accent colour" />
              </div>
            </Field>
            <Field label="Welcome message" hint="Shown to every new employee on their first sign-in.">
              <Textarea value={welcome} onChange={(e) => setWelcome(e.target.value)} className="min-h-[80px]" placeholder="Welcome to Acme. Everything you need for your work lives here." />
            </Field>
            <div className="flex items-center gap-2.5 p-2.5 rounded-[var(--radius-sm)] sunken">
              <CompanyBadge name={name || "??"} logoUrl={logoPreview || logoUrl || null} accent={accent} size="md" />
              <div className="min-w-0">
                <div className="text-sm font-medium truncate">{name || "Company name"}</div>
                <div className="text-[11px] text-muted">How it appears in the workspace switcher</div>
              </div>
            </div>
          </div>
        )}

        {step === "security" && (
          <div className="space-y-[var(--s3)]">
            <SectionTitle icon={<ShieldCheck size={14} />} title="Security baseline" hint="The floor this company starts on. Its own administrators can raise it, never lower it silently." />
            <Switch on={mfa} onChange={setMfa} label="Require two-step sign-in" hint="Everyone must set up a second factor before they can work." />
            <Switch on={restrictDomain} onChange={setRestrictDomain} label="Only allow the company email domain" hint={emailDomain ? `Invitations outside @${emailDomain} are refused.` : "Set an email domain on the first step to use this."} disabled={!emailDomain} />
            <Field label="Data retention (days)" hint="Blank keeps everything. Recordings and logs are pruned past this age.">
              <Input type="number" min={0} value={retention} onChange={(e) => setRetention(e.target.value)} placeholder="No limit" />
            </Field>
          </div>
        )}

        {step === "review" && edit && (
          <div className="space-y-[var(--s3)]">
            <SectionTitle icon={<Save size={14} />} title="Review changes" hint="Only what is listed here is saved. Everything else about the company stays as it is." />
            {!editDirty ? (
              <p className="text-sm text-muted">Nothing has changed yet. Pick a step above to update it.</p>
            ) : (
              <dl className="divide-y">
                {orgChanges.map((k) => (
                  <Row
                    key={k}
                    k={ORG_FIELD_LABEL[k]}
                    v={
                      k === "logo_url" ? (
                        <span className="inline-flex items-center gap-2">
                          <CompanyBadge name={original!.name} logoUrl={original!.logo_url || null} accent={original!.accent_color} size="md" />
                          <ArrowRight size={13} className="text-muted" />
                          <CompanyBadge name={name} logoUrl={current.logo_url || null} accent={accent} size="md" />
                        </span>
                      ) : (
                        <>
                          <span className="text-muted line-through break-words">{showValue(k, original![k])}</span> <ArrowRight size={12} className="inline text-muted" />{" "}
                          <span className="font-medium break-words">{showValue(k, current[k])}</span>
                        </>
                      )
                    }
                  />
                ))}
                {renamedDepts.map((d) => (
                  <Row key={d.id} k="Department renamed" v={<><span className="text-muted line-through">{originalDeptName.get(d.id!)}</span> <ArrowRight size={12} className="inline text-muted" /> <span className="font-medium">{d.name.trim()}</span></>} />
                ))}
                {addedDepts.length > 0 && <Row k="Departments added" v={addedDepts.map((d) => d.name.trim()).join(", ")} />}
                {featureChanges.length > 0 && (
                  <Row k="Features" v={featureChanges.map((key) => `${catalogue.find((f) => f.key === key)?.label || key} ${features[key] ? "on" : "off"}`).join(" · ")} />
                )}
                {inviteAdmin && <Row k="Administrator" v={`${adminName.trim() || adminEmail.trim()} · invited as Super Admin`} />}
              </dl>
            )}
          </div>
        )}

        {step === "review" && !edit && (
          <div className="space-y-[var(--s3)]">
            <SectionTitle icon={<Rocket size={14} />} title="Review" hint="Check it once. The tenant code and slug are generated when you create." />
            <dl className="divide-y">
              <Row k="Company" v={`${name}${industry ? ` · ${industry}` : ""}`} />
              <Row k="Slug" v={slug || "generated from the name"} />
              <Row k="Location" v={`${country} · ${timezone}`} />
              <Row k="Email domain" v={emailDomain || "none"} />
              <Row k="Starts as" v={STATUS_LABEL[startStatus]} />
              <Row k="Primary admin" v={adminEmail ? `${adminName || adminEmail} · invited as super admin` : "none yet — will show as a go-live blocker"} />
              <Row k="Starting point" v={source.kind === "template" ? `Template · ${(templates || []).find((t) => t.key === source.key)?.name || source.key}` : source.kind === "clone" ? `Copy of ${companies.find((c) => c.org_id === source.org)?.name}` : "Blank"} />
              <Row k="Departments" v={depts.length ? depts.map((d) => d.name).join(", ") : "none"} />
              <Row k="Features off" v={catalogue.filter((f) => !features[f.key]).map((f) => f.label).join(", ") || "none — everything on"} />
              <Row k="Security" v={[mfa ? "two-step sign-in required" : "two-step optional", restrictDomain ? "domain restricted" : "any domain", retention ? `${retention}-day retention` : "no retention limit"].join(" · ")} />
            </dl>
            <div className="rounded-[var(--radius-sm)] tone-info px-3 py-2.5 text-[12px]">
              Creating a company makes its own channels, its onboarding checklist and a private onboarding room between your team and their administrators. No employee data is copied from anywhere.
            </div>
          </div>
        )}
      </Card>

      {/* Navigation */}
      <div className="flex items-center justify-between gap-2 mt-[var(--s4)]">
        <Button variant="ghost" disabled={idx === 0 || busy} onClick={() => setStep(steps[Math.max(0, idx - 1)])}>
          <ArrowLeft size={15} /> Back
        </Button>
        {isEdit ? (
          <div className="flex items-center gap-2">
            {step !== "review" && (
              <Button variant="secondary" disabled={!canNext || busy} onClick={() => setStep(steps[Math.min(steps.length - 1, idx + 1)])}>
                Next <ArrowRight size={15} />
              </Button>
            )}
            <Button variant="primary" loading={busy} disabled={!editDirty} onClick={saveEdit} title={editDirty ? undefined : "Nothing has changed yet"}>
              <Save size={15} /> Save changes
            </Button>
          </div>
        ) : step === "review" ? (
          <Button variant="primary" size="lg" loading={busy} disabled={name.trim().length < 2} onClick={create}>
            <Rocket size={16} /> Create {name.trim() || "company"}
          </Button>
        ) : (
          <Button variant="primary" disabled={!canNext} onClick={() => setStep(steps[Math.min(steps.length - 1, idx + 1)])}>
            Next <ArrowRight size={15} />
          </Button>
        )}
      </div>
    </div>
  );
}

function SectionTitle({ icon, title, hint }: { icon: React.ReactNode; title: string; hint: string }) {
  return (
    <div className="mb-1">
      <div className="eyebrow flex items-center gap-1.5">
        {icon} {title}
      </div>
      <div className="text-[12px] text-muted mt-0.5">{hint}</div>
    </div>
  );
}

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 py-2 min-w-0">
      <dt className="text-[12px] text-muted w-[130px] shrink-0">{k}</dt>
      <dd className="text-sm min-w-0 flex-1 break-words">{v}</dd>
    </div>
  );
}
