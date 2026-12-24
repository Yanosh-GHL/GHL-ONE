"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Building2, Check, ChevronDown, Loader2, LogOut, Search, ShieldAlert, UserPlus, X } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Button, Pill, useToast } from "@/components/ui";
import { useSession } from "@/components/providers/SessionProvider";
import { cn } from "@/lib/utils";
import { clearScreenCache } from "@/lib/screens";
import { rpcError, STATUS_LABEL, STATUS_TONE, type Workspace } from "@/components/platform/lib";
import { CompanyBadge } from "@/components/platform/CompanyBadge";
import { SWITCH_NOTE_KEY, addAccount, switchToAccount, useSavedAccounts } from "@/components/shell/AccountSwitcher";
import { SwitchingOverlay, hideSwitching, isSwitching, showSwitching } from "@/components/shell/SwitchingOverlay";

/**
 * The always-visible tenant indicator (§22, §23, §24) — and the one place to change company.
 *
 * Three kinds of entry, kept visibly apart because they mean different things:
 *  1. Companies of the account you are signed in as (member): switch in place, no prompt.
 *  2. Companies of another account saved on this browser: switches ACCOUNT and company in one step
 *     (full reload) — you act there as that account, with its own role and permissions. No prompt:
 *     you authenticated as that account yourself.
 *  3. Administrator Mode (platform staff only): entering a company you are not a member of. A reason
 *     opens an 8-hour visit (0095) — the company's Super Admins are told, it is in the company's own
 *     audit trail, and everything done during it is marked. Re-entering during the visit asks nothing.
 * Every switch is re-checked by set_active_workspace and recorded. Nothing is ever merged across companies.
 */
async function fetchWorkspaces(): Promise<Workspace[] | null> {
  const { data, error } = await createClient().rpc("my_workspaces");
  if (error) return null;
  return (data || []) as unknown as Workspace[];
}

const istHM = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false });
const visitOpen = (w: Workspace) => !!w.visit_ends_at && new Date(w.visit_ends_at).getTime() > Date.now();

export function WorkspaceSwitcher({ className }: { className?: string }) {
  const { profile } = useSession();
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [items, setItems] = React.useState<Workspace[] | null>(null);
  const [q, setQ] = React.useState("");
  const [pending, setPending] = React.useState<Workspace | null>(null);
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState<string | null>(null);
  const ref = React.useRef<HTMLDivElement>(null);
  const { state: accounts } = useSavedAccounts(open);
  // A company switch refreshes in place; the overlay stays until React has finished re-rendering
  // the new company's server components, then goes by itself.
  const [refreshing, startRefresh] = React.useTransition();
  const waitingForRefresh = React.useRef(false);
  React.useEffect(() => {
    if (!refreshing && waitingForRefresh.current) {
      waitingForRefresh.current = false;
      hideSwitching();
    }
  }, [refreshing]);

  const load = React.useCallback(async () => {
    const rows = await fetchWorkspaces();
    if (rows) setItems(rows);
  }, []);

  React.useEffect(() => {
    let alive = true;
    void fetchWorkspaces().then((rows) => {
      if (alive && rows) setItems(rows);
    });
    // A message left by an account switch, shown once after the reload.
    let note: string | null = null;
    try { note = window.sessionStorage.getItem(SWITCH_NOTE_KEY); window.sessionStorage.removeItem(SWITCH_NOTE_KEY); } catch { /* private mode */ }
    if (note) toast.push(note, "info");
    return () => {
      alive = false;
    };
  }, [toast]);

  React.useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const current = React.useMemo(() => {
    const list = items || [];
    return list.find((w) => w.active) || list.find((w) => w.org_id === profile.org_id) || null;
  }, [items, profile.org_id]);

  const administrative = current?.mode === "platform_admin";
  const t = q.trim().toLowerCase();
  const match = (...v: (string | null | undefined)[]) => !t || v.some((x) => (x || "").toLowerCase().includes(t));
  /*
    Each company is listed once, in the first section that applies:
      1. the signed-in account is a member      → switch in place
      2. a saved account on this browser is one → switch account + company
      3. neither, but platform staff            → Administrator Mode (reason, audited)
    The two sources (my_workspaces from the database, saved accounts from this browser's cookie) do
    not know about each other, so the de-duplication happens here. Display only: every entry is still
    re-checked by set_active_workspace as the account that makes it.
  */
  const allMine = (items || []).filter((w) => w.mode === "member");
  const mineIds = new Set(allMine.map((w) => w.org_id));
  const savedAll = (accounts?.enabled ? accounts.saved : []).filter((a) => a.id !== profile.id);
  const saved = savedAll.map((a) => ({ ...a, orgs: a.orgs.filter((o) => !mineIds.has(o.id)), coveredAbove: a.orgs.length > 0 && a.orgs.every((o) => mineIds.has(o.id)) }));
  const savedIds = new Set(saved.flatMap((a) => a.orgs.map((o) => o.id)));
  const mine = allMine.filter((w) => match(w.name, w.slug, w.tenant_code));
  // The company you are in right now in Administrator Mode stays listed (ticked, with Leave).
  const staff = (items || []).filter((w) => w.mode === "platform_admin" && (w.active || !savedIds.has(w.org_id)) && match(w.name, w.slug, w.tenant_code));
  const vaultOn = !!accounts?.enabled;

  async function enter(w: Workspace, why?: string) {
    if (isSwitching()) return;
    setBusy(w.org_id);
    showSwitching(w.mode === "platform_admin" ? `Entering ${w.name}…` : `Switching to ${w.name}…`);
    const { error } = await createClient().rpc("set_active_workspace", { p_org: w.org_id, p_reason: why || undefined });
    setBusy(null);
    if (error) {
      hideSwitching();
      toast.push(rpcError(error.message), "danger");
      return;
    }
    clearScreenCache();
    setOpen(false);
    setPending(null);
    setReason("");
    setQ("");
    toast.push(w.mode === "platform_admin" ? `Entered ${w.name} in Administrator Mode` : `Switched to ${w.name}`, "success");
    // Every server component must re-read against the new tenant — never mix two companies in one view.
    waitingForRefresh.current = true;
    startRefresh(() => {
      router.push("/");
      router.refresh();
    });
    load();
  }

  async function leave() {
    if (isSwitching()) return;
    setBusy("leave");
    showSwitching("Leaving Administrator Mode…");
    const { error } = await createClient().rpc("leave_admin_mode");
    setBusy(null);
    if (error) { hideSwitching(); toast.push(rpcError(error.message), "danger"); return; }
    clearScreenCache();
    setOpen(false);
    toast.push("Left Administrator Mode — you are back in your own company", "success");
    waitingForRefresh.current = true;
    startRefresh(() => {
      router.push("/");
      router.refresh();
    });
    load();
  }

  async function viaAccount(accountId: string, orgId: string) {
    if (isSwitching()) return;
    setOpen(false);
    setBusy(orgId ? accountId + orgId : accountId);
    clearScreenCache();
    const err = await switchToAccount(accountId, orgId);
    if (err) { setBusy(null); toast.push(err, "danger"); }
  }

  async function add() {
    if (isSwitching()) return;
    setOpen(false);
    setBusy("add");
    const err = await addAccount();
    if (err) { setBusy(null); toast.push(err, "danger"); }
  }

  function pickStaff(w: Workspace) {
    if (visitOpen(w)) { void enter(w); return; }   // visit still open: no reason asked again
    setPending(pending?.org_id === w.org_id ? null : w);
    setReason("");
  }

  const name = current?.name || "Workspace";
  const badge = current ? (
    <CompanyBadge name={current.name} logoUrl={current.logo_url} accent={current.accent_color} size="sm" ring={administrative} />
  ) : (
    <Building2 size={15} className="text-muted shrink-0" />
  );

  return (
    <div ref={ref} className={cn("relative shrink-0", className)}>
      <SwitchingOverlay onTimeout={() => { setBusy(null); toast.push("Switching is taking longer than expected. Check your connection, then try again.", "danger"); }} />
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={cn(
          "flex items-center gap-2 h-9 pl-1.5 pr-2 rounded-[var(--radius-sm)] border max-w-[46vw] sm:max-w-[260px] transition-colors",
          administrative ? "border-[var(--orange)] bg-[var(--orange-bg)]" : "border-[var(--line)] bg-[var(--bg)] hover:border-[var(--line-strong)]"
        )}
        title={administrative ? `${name} — you are here in Administrator Mode as platform staff, not as a member` : name}
        aria-label={`Current company: ${name}${administrative ? " (Administrator Mode)" : ""}`}
      >
        {badge}
        <span className="min-w-0 hidden sm:block text-left leading-tight">
          <span className="block text-[13px] font-medium truncate max-w-[150px]">{name}</span>
          {administrative ? (
            <span className="block text-[10px] font-semibold uppercase tracking-wide text-orange">Administrator mode</span>
          ) : current?.tenant_code ? (
            /* Labelled: a bare code under your own name reads as YOUR employee code. It is the company's. */
            <span className="block text-[10px] text-muted truncate" title={`Company code ${current.tenant_code}`}>
              Company · {current.tenant_code}
            </span>
          ) : null}
        </span>
        {administrative && <ShieldAlert size={14} className="text-orange sm:hidden" />}
        <ChevronDown size={13} className="text-muted shrink-0 max-[479px]:hidden" />
      </button>

      {open && (
        <div className="absolute left-0 top-full mt-1 z-[80] card anim-pop w-[min(94vw,360px)] overflow-hidden" style={{ boxShadow: "var(--shadow-lg)" }}>
          {administrative && current && (
            <div className="px-3 py-2 border-b bg-[var(--orange-bg)] text-[11px]">
              <div className="flex items-center gap-1.5 font-semibold text-orange"><ShieldAlert size={12} /> Administrator Mode · {current.name}</div>
              <div className="text-2 mt-0.5">
                You are here as platform staff{current.visit_ends_at ? `, until ${istHM.format(new Date(current.visit_ends_at))}` : ""}. Everything you do is marked in this company&apos;s audit log.
              </div>
              <Button size="xs" variant="ghost" className="mt-1" onClick={leave} loading={busy === "leave"}><LogOut size={12} /> Leave Administrator Mode</Button>
            </div>
          )}
          {(items || []).length + saved.length > 5 && (
            <div className="px-3 pt-2.5 pb-2 border-b">
              <div className="relative">
                <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted pointer-events-none" />
                <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search companies…" className="input pl-8 h-8 text-[13px]" />
              </div>
            </div>
          )}

          <div className="max-h-[56vh] overflow-y-auto py-1">
            {items === null && (
              <div className="flex items-center gap-2 px-3 py-3 text-sm text-muted">
                <Loader2 size={14} className="animate-spin" /> Loading…
              </div>
            )}

            {/* 1. This account */}
            {items !== null && mine.length > 0 && (
              <Section title={profile.email || "This account"} hint="Signed in">
                {mine.map((w) => (
                  <Row key={w.org_id} onClick={() => !w.active && enter(w)} busy={busy === w.org_id} disabled={!!busy} active={w.active && !administrative}>
                    <CompanyBadge name={w.name} logoUrl={w.logo_url} accent={w.accent_color} size="md" />
                    <RowText name={w.name} active={w.active && !administrative} sub={w.tenant_code || w.slug} status={w.status} />
                  </Row>
                ))}
              </Section>
            )}

            {/* 2. Other accounts saved on this browser */}
            {saved.map((a) => (
              <Section key={a.id} title={a.email} hint="Saved account">
                {a.orgs.length === 0 ? (
                  // Every company of this account is already listed above (or none is known):
                  // keep the account itself reachable.
                  <Row onClick={() => viaAccount(a.id, "")} busy={busy === a.id} disabled={!!busy} title={`Switch to ${a.email}`}>
                    <span className="w-7 h-7 rounded-[var(--radius-sm)] sunken flex items-center justify-center shrink-0"><UserPlus size={13} className="text-muted" /></span>
                    <RowText name="Switch to this account" sub={a.coveredAbove ? `as ${a.name} · its companies are listed above` : `as ${a.name}${a.org ? ` · ${a.org}` : ""}`} />
                  </Row>
                ) : (
                  a.orgs
                    .filter((o) => match(o.name, o.code, a.email))
                    .map((o) => (
                      <Row key={a.id + o.id} onClick={() => viaAccount(a.id, o.id)} busy={busy === a.id + o.id} disabled={!!busy} title={`Switch to ${a.email} in ${o.name}`}>
                        <CompanyBadge name={o.name} logoUrl={o.logo ?? null} accent={o.accent} size="md" />
                        <RowText name={o.name} sub={`as ${a.name}`} />
                      </Row>
                    ))
                )}
              </Section>
            ))}

            {/* 3. Administrator Mode (platform staff) */}
            {items !== null && staff.length > 0 && (
              <Section title="Administrator mode" hint="Platform staff" tone="orange">
                {staff.map((w) => {
                  const isPending = pending?.org_id === w.org_id;
                  const openVisit = visitOpen(w);
                  return (
                    <div key={w.org_id}>
                      <Row onClick={() => !w.active && pickStaff(w)} busy={busy === w.org_id} disabled={!!busy} active={w.active}>
                        <CompanyBadge name={w.name} logoUrl={w.logo_url} accent={w.accent_color} size="md" ring />
                        <RowText
                          name={w.name}
                          active={w.active}
                          sub={openVisit ? `Visit open until ${istHM.format(new Date(w.visit_ends_at!))}` : w.tenant_code || w.slug}
                          status={w.status}
                          pill={<Pill tone="tone-orange">Admin</Pill>}
                        />
                      </Row>
                      {isPending && (
                        <div className="mx-2 mb-2 mt-1 p-2.5 rounded-[var(--radius-sm)] border border-[var(--orange)] bg-[var(--orange-bg)]">
                          <div className="text-[11px] font-semibold text-orange flex items-center gap-1.5">
                            <ShieldAlert size={12} /> Entering as platform staff
                          </div>
                          <p className="text-[11px] text-2 mt-1">
                            You are not a member of {w.name}. Say why — it goes into the company&apos;s own audit trail and its Super Admins are told.
                            You won&apos;t be asked again for 8 hours.
                          </p>
                          <input
                            autoFocus
                            value={reason}
                            onChange={(e) => setReason(e.target.value)}
                            placeholder="Reason for entering this company"
                            className="input h-8 text-[13px] mt-1.5"
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && reason.trim().length >= 12) enter(w, reason.trim());
                            }}
                          />
                          <div className="flex items-center justify-between gap-1.5 mt-1.5">
                            <span className="text-[10px] text-muted">{reason.trim().length < 12 ? `${12 - reason.trim().length} more characters` : ""}</span>
                            <span className="flex gap-1.5">
                              <Button size="xs" variant="ghost" onClick={() => setPending(null)}>
                                <X size={13} /> Cancel
                              </Button>
                              <Button size="xs" variant="primary" loading={busy === w.org_id} disabled={reason.trim().length < 12} onClick={() => enter(w, reason.trim())}>
                                Enter company
                              </Button>
                            </span>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </Section>
            )}
            {items !== null && t && mine.length + staff.length === 0 && saved.length === 0 && <div className="px-3 py-3 text-sm text-muted">No company matches “{q}”.</div>}
          </div>

          <div className="border-t px-1 py-1">
            {vaultOn && saved.length < (accounts?.max ?? 3) && (
              <button type="button" onClick={add} disabled={!!busy} className="w-full flex items-center gap-2 px-2 h-8 rounded-[var(--radius-sm)] text-sm row-hover text-left">
                {busy === "add" ? <Loader2 size={14} className="animate-spin text-muted" /> : <UserPlus size={14} className="text-muted" />}
                Add another account
              </button>
            )}
            <div className="px-2 py-1 text-[10px] text-muted">Data never mixes between companies. Every switch is re-checked and recorded.</div>
          </div>
        </div>
      )}
    </div>
  );
}

function Section({ title, hint, tone, children }: { title: string; hint?: string; tone?: "orange"; children: React.ReactNode }) {
  return (
    <div className="px-1 pb-1">
      <div className="flex items-center justify-between gap-2 px-2 pt-2 pb-1">
        <span className={cn("text-[10px] font-semibold uppercase tracking-wide truncate", tone === "orange" ? "text-orange" : "text-muted")}>{title}</span>
        {hint && <span className="text-[10px] text-muted shrink-0">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

function Row({ children, onClick, busy, disabled, active, title }: { children: React.ReactNode; onClick: () => void; busy?: boolean; disabled?: boolean; active?: boolean; title?: string }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick} title={title} className={cn("w-full flex items-center gap-2.5 px-2 py-1.5 rounded-[var(--radius-sm)] text-left row-hover", active && "bg-[var(--neutral-bg)]")}>
      {children}
      {busy && <Loader2 size={14} className="animate-spin text-muted shrink-0" />}
    </button>
  );
}

function RowText({ name, sub, active, status, pill }: { name: string; sub?: string | null; active?: boolean; status?: string; pill?: React.ReactNode }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="flex items-center gap-1.5 min-w-0">
        <span className="text-sm font-medium truncate">{name}</span>
        {active && <Check size={13} className="text-[var(--success)] shrink-0" />}
      </span>
      <span className="flex items-center gap-1.5 mt-0.5 min-w-0">
        {pill}
        {sub && <span className="text-[10px] text-muted truncate">{sub}</span>}
        {status && status !== "active" && <Pill tone={STATUS_TONE[status] || "tone-neutral"}>{STATUS_LABEL[status] || status}</Pill>}
      </span>
    </span>
  );
}
