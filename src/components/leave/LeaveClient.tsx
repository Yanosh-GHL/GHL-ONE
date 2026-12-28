"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { CalendarDays, Check, Clock, Palmtree, Plus, X, Users, Sparkles } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Avatar, Button, Card, CardHeader, EmptyState, PageHeader, Pill, Tabs, Textarea, useToast } from "@/components/ui";
import { PersonChip } from "@/components/tasks/TaskBits";
import { useSession } from "@/components/providers/SessionProvider";
import { Blink, useSeen } from "@/components/providers/ActivityProvider";
import { announceDataChange, onData } from "@/components/providers/LiveDataProvider";
import { APPROVAL_STATUS_TONE, cn, fmtDate, fmtTime, isAdminRole, isLeadPlus, isManagerPlus } from "@/lib/utils";
import { addDays, dayLabel, fmtMinutes, istDay } from "@/components/attendance/attendanceUtils";
import { ApplyLeaveModal } from "./ApplyLeaveModal";
import { PermissionModal } from "./PermissionModal";
import { LeaveImpact } from "./LeaveImpact";
import { HolidaysTab } from "./HolidaysTab";
import { LeaveRequestCard, type Overlap } from "./LeaveRequestCard";
import { fmtDays, leaveStatusLabel, leaveWithdrawn, timelineFor, type AwayPermissionRow, type Balance, type HandoverTask, type Holiday, type LeaveRow, type LeaveType, type PermissionRow } from "./leaveUtils";

export type LeaveData = {
  balances: Balance[];
  types: LeaveType[];
  mine: LeaveRow[];
  team: LeaveRow[];
  myPermissions: PermissionRow[];
  teamPermissions: PermissionRow[];
  awayPermissions: AwayPermissionRow[];
  permissionMaxMinutesDay: number;
  permissionMaxMinutesMonth: number;
  holidays: Holiday[];
  tasks: HandoverTask[];
  canApproveLeave: boolean;
  canHr: boolean;
};

type TabKey = "mine" | "team" | "holidays";

/** A section title that sits above its card, with a coloured icon so the sections are easy to tell apart. */
function SectionHeading({ icon, tone, title, subtitle, action }: { icon: React.ReactNode; tone: string; title: string; subtitle: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-1">
      <div className="flex items-center gap-2.5 min-w-0">
        <span className={cn("w-9 h-9 rounded-[var(--radius-sm)] flex items-center justify-center shrink-0", tone)}>{icon}</span>
        <div className="min-w-0">
          <h2 className="h2 truncate">{title}</h2>
          <div className="text-xs text-muted">{subtitle}</div>
        </div>
      </div>
      {action}
    </div>
  );
}

export function LeaveClient({ data, initialTab }: { data: LeaveData; initialTab?: string }) {
  const { profile } = useSession();
  const router = useRouter();
  const toast = useToast();
  useSeen("nav:/leave");
  const today = istDay();
  const iAmManagerOf = data.team.some((l) => l.manager_id === profile.id);
  const manager = isManagerPlus(profile.role) || iAmManagerOf;
  const hr = isAdminRole(profile.role) || data.canHr || data.canApproveLeave;
  const showTeam = manager || hr || isLeadPlus(profile.role);
  const [tab, setTab] = React.useState<TabKey>(initialTab === "holidays" ? "holidays" : initialTab === "team" && showTeam ? "team" : "mine");
  const [applyOpen, setApplyOpen] = React.useState(false);
  const [permOpen, setPermOpen] = React.useState(false);
  const [permNoteFor, setPermNoteFor] = React.useState<string | null>(null);
  const [permNote, setPermNote] = React.useState("");
  const [busy, setBusy] = React.useState<string | null>(null);
  const [noteFor, setNoteFor] = React.useState<string | null>(null);
  const [note, setNote] = React.useState("");
  const [impactFor, setImpactFor] = React.useState<string | null>(null);

  /** Reasons are private to the employee, their managers and HR (0102); the database enforces it, this only words the card. */
  const reasonPrivate = (l: LeaveRow) => !(hr || l.manager_id === profile.id || l.user_id === profile.id);
  const typeOf = (l: LeaveRow) => data.types.find((t) => t.id === l.leave_type_id);
  const typeName = (l: LeaveRow) => typeOf(l)?.name || l.kind.replace(/_/g, " ");
  const range = (l: LeaveRow) => `${fmtDate(l.starts_on)}${l.ends_on !== l.starts_on ? ` → ${fmtDate(l.ends_on)}` : ""}${l.half_day ? " · half day" : ""}`;

  /** Manager step vs HR step for a pending request. */
  const stage = (l: LeaveRow): "manager" | "hr" | null => {
    if (l.status !== "pending") return null;
    return l.manager_decision !== "approved" ? "manager" : null;
  };
  const canDecide = (l: LeaveRow) => {
    const s = stage(l);
    if (!s || l.user_id === profile.id) return false;
    // HR is view-only: only the manager (or management above them) decides.
    return isManagerPlus(profile.role) || l.manager_id === profile.id;
  };

  async function decide(l: LeaveRow, decision: "approved" | "rejected", decisionNote?: string) {
    const s = stage(l);
    if (!s) return;
    setBusy(l.id);
    const patch = s === "manager" ? { manager_decision: decision, manager_note: decisionNote || null, decision_note: decisionNote || null } : { hr_decision: decision, decision_note: decisionNote || null };
    const { error } = await createClient().from("leaves").update(patch).eq("id", l.id);
    setBusy(null);
    setNoteFor(null);
    setNote("");
    if (error) return toast.push(error.message, "danger");
    toast.push(decision === "approved" ? "Leave approved" : "Leave declined", decision === "approved" ? "success" : "info");
    announceDataChange("leaves");
    router.refresh();
  }
  async function cancel(l: LeaveRow) {
    if (!window.confirm("Withdraw this request?")) return;
    setBusy(l.id);
    const { error } = await createClient().from("leaves").update({ status: "rejected", decision_note: "Withdrawn by employee" }).eq("id", l.id);
    setBusy(null);
    if (error) return toast.push(error.message, "danger");
    toast.push("Request withdrawn", "info");
    announceDataChange("leaves");
    router.refresh();
  }

  async function decidePermission(p: PermissionRow, decision: "approved" | "rejected", decisionNote?: string) {
    if (p.status !== "pending" || p.user_id === profile.id) return;
    setBusy(p.id);
    const { error } = await createClient()
      .from("hourly_permissions")
      .update({ status: decision, decision_note: decisionNote || null })
      .eq("id", p.id);
    setBusy(null);
    setPermNoteFor(null);
    setPermNote("");
    if (error) return toast.push(error.message, "danger");
    toast.push(decision === "approved" ? "Permission approved" : "Permission declined", decision === "approved" ? "success" : "info");
    announceDataChange("hourly_permissions");
    router.refresh();
  }

  async function cancelPermission(p: PermissionRow) {
    if (!window.confirm("Withdraw this hourly permission request?")) return;
    setBusy(p.id);
    const { error } = await createClient().from("hourly_permissions").update({ status: "cancelled" }).eq("id", p.id);
    setBusy(null);
    if (error) return toast.push(error.message, "danger");
    toast.push("Permission withdrawn", "info");
    announceDataChange("hourly_permissions");
    router.refresh();
  }

  // The HR queue first: what is waiting on HR and can be decided by this person, then everything else by start date.
  const pendingTeam = data.team
    .filter((l) => l.status === "pending" && l.user_id !== profile.id)
    .sort((a, b) => Number(stage(b) === "hr" && canDecide(b)) - Number(stage(a) === "hr" && canDecide(a)) || a.starts_on.localeCompare(b.starts_on));
  const actionable = pendingTeam.filter(canDecide);

  // Each requester's balances, so the reviewer sees "left after this". Only people allowed to read them get an answer.
  const [balancesBy, setBalancesBy] = React.useState<Record<string, Balance[]>>({});
  const [balancesTick, setBalancesTick] = React.useState(0);
  React.useEffect(() => onData(["leaves", "company_holidays"], () => setBalancesTick((t) => t + 1)), []);
  const pendingUsers = [...new Set(pendingTeam.map((l) => l.user_id))].sort().join(",");
  React.useEffect(() => {
    if (!pendingUsers || !showTeam) return;
    let alive = true;
    const supabase = createClient();
    Promise.all(pendingUsers.split(",").map((u) => supabase.rpc("my_leave_balances", { p_user: u }).then(({ data, error }) => [u, error ? null : (data || [])] as const))).then((rows) => {
      if (!alive) return;
      const next: Record<string, Balance[]> = {};
      for (const [u, b] of rows) if (b) next[u] = b as Balance[];
      setBalancesBy(next);
    });
    return () => { alive = false; };
  }, [pendingUsers, showTeam, balancesTick]);

  // Who else in the requester's department is off on overlapping dates (pending or approved).
  const { people } = useSession();
  const overlapsFor = (l: LeaveRow): Overlap[] => {
    const dept = people.find((p) => p.id === l.user_id)?.department_id;
    if (!dept) return [];
    return data.team
      .filter((o) => o.id !== l.id && o.user_id !== l.user_id && (o.status === "approved" || o.status === "pending") && o.starts_on <= l.ends_on && o.ends_on >= l.starts_on && people.find((p) => p.id === o.user_id)?.department_id === dept)
      .map((o) => ({ name: people.find((p) => p.id === o.user_id)?.full_name || "Someone", from: o.starts_on, to: o.ends_on, pending: o.status === "pending" }));
  };
  /*
    "Recently decided" showed the latest fifteen decisions and nothing else, so an approved request
    became unreachable as soon as fifteen more were decided — there was no way to answer "what have
    we approved?". The same list now filters by outcome and can be shown in full.
  */
  const [decidedFilter, setDecidedFilter] = React.useState<"all" | "approved" | "rejected">("all");
  const [showAllDecided, setShowAllDecided] = React.useState(false);
  const decidedAll = React.useMemo(
    () =>
      data.team
        .filter((l) => l.status !== "pending" && l.user_id !== profile.id)
        // "Declined" means an approver said no — a request the employee withdrew is not one.
        .filter((l) => decidedFilter === "all" || (l.status === decidedFilter && !(decidedFilter === "rejected" && leaveWithdrawn(l))))
        .sort((a, b) => b.starts_on.localeCompare(a.starts_on)),
    [data.team, profile.id, decidedFilter]
  );
  const decidedTeam = showAllDecided ? decidedAll : decidedAll.slice(0, 15);
  const upcomingHolidays = data.holidays.filter((h) => h.starts_at.slice(0, 10) >= today).slice(0, 8);
  const pastHolidays = data.holidays.filter((h) => h.starts_at.slice(0, 10) < today).length;

  function goTab(t: TabKey) {
    setTab(t);
    const q = new URLSearchParams(window.location.search);
    if (t === "mine") q.delete("tab"); else q.set("tab", t);
    window.history.replaceState(null, "", `/leave${q.size ? `?${q}` : ""}`);
  }

  const pendingTeamPerms = data.teamPermissions.filter((p) => p.status === "pending" && p.user_id !== profile.id);
  const canDecidePerm = (p: PermissionRow) => p.status === "pending" && p.user_id !== profile.id && (isManagerPlus(profile.role) || p.manager_id === profile.id);
  const actionablePerms = pendingTeamPerms.filter(canDecidePerm);
  const decidedTeamPerms = data.teamPermissions.filter((p) => p.status !== "pending" && p.user_id !== profile.id);
  const thisMonth = today.slice(0, 7);
  const usedPermMinutesMonth = data.myPermissions
    .filter((p) => p.day.startsWith(thisMonth) && (p.status === "approved" || p.status === "pending"))
    .reduce((a, p) => a + p.duration_minutes, 0);

  const tabs: { key: TabKey; label: React.ReactNode; count?: number }[] = [
    { key: "mine", label: "My requests", count: (data.mine.filter((l) => l.status === "pending").length + data.myPermissions.filter((p) => p.status === "pending").length) || undefined },
    ...(showTeam ? [{ key: "team" as const, label: <span className="inline-flex items-center gap-1.5">Team requests <Blink zone="nav:/leave" /></span>, count: (actionable.length + actionablePerms.length) || undefined }] : []),
    { key: "holidays", label: "Holidays" },
  ];

  return (
    <div className="page">
      <PageHeader eyebrow="Workforce" title="Leave" subtitle="Balances, requests and who is away — with handover built in." actions={<div className="flex items-center gap-2 flex-wrap"><Button variant="secondary" onClick={() => setPermOpen(true)}><Clock size={15} /> Request permission</Button><Button variant="primary" onClick={() => setApplyOpen(true)}><Plus size={15} /> Apply for leave</Button></div>} />

      {/* Balances */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7 gap-[var(--s2)] mb-[var(--s4)] stagger">
        {data.balances.map((b) => {
          const unlimited = b.remaining == null;
          const pct = unlimited || !Number(b.allocated) ? 0 : Math.min(100, (Number(b.used) / Number(b.allocated)) * 100);
          return (
            <div key={b.leave_type_id} className="card px-[var(--s3)] py-[var(--s3)] min-w-0 relative overflow-hidden">
              <span className="absolute left-0 top-0 bottom-0 w-1" style={{ background: b.color }} />
              <div className="flex items-center justify-between gap-1"><div className="eyebrow truncate">{b.name}</div><span className="pill tone-neutral text-[10px]">{b.code}</span></div>
              <div className="text-[1.4rem] font-semibold num leading-tight mt-1">{unlimited ? "∞" : fmtDays(b.remaining)}</div>
              <div className="text-[11px] text-muted truncate">{unlimited ? `${fmtDays(b.used)} used` : `${fmtDays(b.used)} used of ${fmtDays(b.allocated)}`}{Number(b.pending) > 0 ? ` · ${fmtDays(b.pending)} pending` : ""}</div>
              {!unlimited && <div className="h-1 rounded-full sunken mt-2 overflow-hidden"><div className="h-full rounded-full" style={{ width: `${pct}%`, background: b.color }} /></div>}
            </div>
          );
        })}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_340px] gap-[var(--s3)] items-start">
        <div className="min-w-0 space-y-[var(--s3)]">
          <Tabs tabs={tabs} value={tab} onChange={goTab} />

          {tab === "holidays" && <HolidaysTab onChanged={() => router.refresh()} />}

          {tab === "mine" && (
            <>
              <Card>
                <CardHeader title="My requests" subtitle={data.mine.length ? `${data.mine.length} request${data.mine.length === 1 ? "" : "s"} this year` : undefined} />
                {data.mine.length === 0 ? (
                  <EmptyState icon={<Palmtree size={18} />} title="No leave requests yet" hint="Apply above — your manager is notified instantly and you will see each step here." action={<Button size="sm" variant="primary" onClick={() => setApplyOpen(true)}><Plus size={14} /> Apply for leave</Button>} />
                ) : (
                  <div className="divide-y border-t">
                    {data.mine.map((l) => (
                      <div key={l.id} className="px-[var(--s4)] py-3">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: typeOf(l)?.color || "var(--line-strong)" }} />
                          <span className="text-sm font-medium">{typeName(l)}</span>
                          <span className="text-sm num text-2">{range(l)}</span>
                          <span className="text-xs text-muted num">{fmtDays(l.days)}d</span>
                          {leaveWithdrawn(l) ? <Pill tone="tone-muted">Cancelled</Pill> : <Pill tone={APPROVAL_STATUS_TONE[l.status]}>{leaveStatusLabel(l.status)}</Pill>}
                          {l.status === "pending" && <Button size="xs" variant="ghost" className="ml-auto" loading={busy === l.id} onClick={() => cancel(l)}>Withdraw</Button>}
                        </div>
                        {l.note && <div className="text-xs text-muted mt-1">{l.note}</div>}
                        <Timeline leave={l} requiresHr={!!typeOf(l)?.requires_hr} />
                        {l.handover && (l.handover as { backup_user_id?: string }).backup_user_id && (
                          <div className="text-[11px] text-muted mt-1.5 inline-flex items-center gap-1.5"><Users size={11} /> Backup: <PersonChip id={(l.handover as { backup_user_id: string }).backup_user_id} size={14} /> · {((l.handover as { items?: unknown[] }).items || []).length} task(s) handed over{(l.handover as { restored_at?: string }).restored_at ? " · returned" : ""}</div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </Card>

              <Card>
                <CardHeader
                  title={<span className="inline-flex items-center gap-2"><Clock size={15} className="text-muted" /> My hourly permissions</span>}
                  subtitle={`${fmtMinutes(usedPermMinutesMonth)} used this month of ${fmtMinutes(data.permissionMaxMinutesMonth)}`}
                  action={<Button size="xs" variant="secondary" onClick={() => setPermOpen(true)}><Plus size={12} /> Request</Button>}
                />
                {data.myPermissions.length === 0 ? (
                  <EmptyState icon={<Clock size={18} />} title="No hourly permissions yet" hint="Need a couple of hours away for an appointment or errand? Request hourly permission without using a full or half-day leave." className="py-[var(--s4)]" />
                ) : (
                  <div className="divide-y border-t">
                    {data.myPermissions.map((p) => (
                      <div key={p.id} className="px-[var(--s4)] py-2.5">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-medium num">{dayLabel(p.day)}</span>
                          <span className="text-sm num text-2">{p.start_time.slice(0, 5)} – {p.end_time.slice(0, 5)}</span>
                          <Pill tone="tone-info">{fmtMinutes(p.duration_minutes)}</Pill>
                          <Pill tone={p.status === "cancelled" ? "tone-muted" : APPROVAL_STATUS_TONE[p.status as "pending" | "approved" | "rejected"]}>
                            {p.status === "cancelled" ? "Cancelled" : leaveStatusLabel(p.status as "pending" | "approved" | "rejected")}
                          </Pill>
                          {p.status === "pending" && (
                            <Button size="xs" variant="ghost" className="ml-auto" loading={busy === p.id} onClick={() => cancelPermission(p)}>Withdraw</Button>
                          )}
                        </div>
                        <div className="mt-1.5 rounded-[var(--radius-sm)] bg-[var(--neutral-bg)] px-2.5 py-1.5 text-sm text-[var(--fg)]">
                          <span className="text-xs font-medium text-muted mr-1.5">Reason:</span>{p.reason}
                        </div>
                        <div className="text-[11px] text-muted mt-1 flex items-center gap-2 flex-wrap">
                          <span>Requested {fmtDate(p.created_at)} · {fmtTime(p.created_at)}</span>
                          {p.decided_by && p.decided_at && (
                            <>
                              <span>·</span>
                              <span className="inline-flex items-center gap-1">Decided by <PersonChip id={p.decided_by} size={13} /> on {fmtDate(p.decided_at)} · {fmtTime(p.decided_at)}</span>
                            </>
                          )}
                          {p.decision_note && <span>· Note: {p.decision_note}</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            </>
          )}

          {tab === "team" && showTeam && (
            <>
              <section className="space-y-[var(--s2)]">
                <SectionHeading
                  icon={<CalendarDays size={18} />}
                  tone="tone-warn"
                  title="Awaiting a decision"
                  subtitle={actionable.length ? `${actionable.length} for you` : pendingTeam.length ? `${pendingTeam.length} pending elsewhere` : "Nothing pending"}
                />
                <Card className="border-[var(--line-strong)]! shadow-[var(--shadow)]!">
                  {pendingTeam.length === 0 ? (
                    <EmptyState title="No pending requests" className="py-[var(--s4)]" />
                  ) : (
                    <div className="p-[var(--s3)] space-y-[var(--s3)]">
                      {pendingTeam.map((l) => {
                        const s = stage(l);
                        const mine = canDecide(l);
                        return (
                          <div key={l.id} className={cn(!mine && "opacity-70")}>
                            <LeaveRequestCard leave={l} type={typeOf(l)} balance={balancesBy[l.user_id]?.find((x) => x.leave_type_id === l.leave_type_id)} overlaps={overlapsFor(l)} stage={s} reasonPrivate={reasonPrivate(l)} viewerDecides={s === "manager" ? l.manager_id === profile.id : mine}>
                              {mine && (
                                <div className="flex items-center gap-1 flex-wrap pt-0.5">
                                  <Button size="xs" variant="success" loading={busy === l.id} onClick={() => decide(l, "approved")}><Check size={12} /> Approve</Button>
                                  <Button size="xs" variant="ghost" disabled={busy === l.id} onClick={() => { setNoteFor(noteFor === l.id ? null : l.id); setNote(""); }}><X size={12} /> Decline</Button>
                                  <Button size="xs" variant={impactFor === l.id ? "primary" : "secondary"} onClick={() => setImpactFor(impactFor === l.id ? null : l.id)} title="Coverage collisions and what depends on this person"><Sparkles size={12} /> What breaks?</Button>
                                </div>
                              )}
                              {impactFor === l.id && <LeaveImpact leaveId={l.id} userId={l.user_id} from={l.starts_on} to={l.ends_on} />}
                              {noteFor === l.id && (
                                <div className="mt-1 flex items-end gap-2">
                                  <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Tell them why (optional)" style={{ minHeight: 44 }} className="flex-1" />
                                  <Button size="sm" variant="danger" loading={busy === l.id} onClick={() => decide(l, "rejected", note.trim() || undefined)}>Decline</Button>
                                </div>
                              )}
                            </LeaveRequestCard>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </Card>
              </section>
              <div className="mt-[var(--s5)]! grid grid-cols-1 xl:grid-cols-2 gap-[var(--s4)] items-start">
                <div className="min-w-0 space-y-[var(--s2)]">
                  <SectionHeading
                    icon={<Palmtree size={18} />}
                    tone="tone-success"
                    title={decidedFilter === "approved" ? "Approved leave" : decidedFilter === "rejected" ? "Declined leave" : "Leave history"}
                    subtitle={`${decidedAll.length} request${decidedAll.length === 1 ? "" : "s"}`}
                    action={
                      <div className="inline-flex rounded-[var(--radius-sm)] border overflow-hidden" role="group" aria-label="Filter leave history">
                        {(["all", "approved", "rejected"] as const).map((f) => (
                          <button
                            key={f}
                            type="button"
                            onClick={() => { setDecidedFilter(f); setShowAllDecided(false); }}
                            aria-pressed={decidedFilter === f}
                            className={cn(
                              "px-2.5 h-7 text-[12px] transition-colors",
                              decidedFilter === f ? "bg-[var(--brand)] text-white font-medium" : "bg-[var(--bg)] hover:bg-[var(--neutral-bg)]"
                            )}
                          >
                            {f === "all" ? "All" : f === "approved" ? "Approved" : "Declined"}
                          </button>
                        ))}
                      </div>
                    }
                  />
                  <Card className="border-[var(--line-strong)]! shadow-[var(--shadow)]!">
                    {decidedTeam.length === 0 ? <EmptyState title="Nothing yet" className="py-[var(--s4)]" /> : (
                      <div className="p-[var(--s3)] space-y-[var(--s3)]">
                        {decidedTeam.map((l) => (
                          <LeaveRequestCard key={l.id} leave={l} type={typeOf(l)} reasonPrivate={reasonPrivate(l)} compact />
                        ))}
                        {decidedAll.length > decidedTeam.length && (
                          <button
                            type="button"
                            onClick={() => setShowAllDecided(true)}
                            className="w-full text-center text-xs text-muted hover:text-[var(--fg)] py-1.5"
                          >
                            Show all {decidedAll.length}
                          </button>
                        )}
                      </div>
                    )}
                  </Card>
                </div>
                <div className="min-w-0 space-y-[var(--s2)]">
                  <SectionHeading
                    icon={<Clock size={18} />}
                    tone="tone-info"
                    title="Hourly permissions"
                    subtitle={actionablePerms.length ? `${actionablePerms.length} awaiting your decision` : `${pendingTeamPerms.length} pending · ${decidedTeamPerms.length} decided`}
                  />
                  <Card className="border-[var(--line-strong)]! shadow-[var(--shadow)]!">
                    {pendingTeamPerms.length === 0 && decidedTeamPerms.length === 0 ? (
                      <EmptyState title="No hourly permission requests" className="py-[var(--s4)]" />
                    ) : (
                      <div className="divide-y">
                        {pendingTeamPerms.map((p) => {
                          const mine = canDecidePerm(p);
                          return (
                            <div key={p.id} className={cn("px-[var(--s4)] py-3 space-y-1.5", !mine && "opacity-75")}>
                              <div className="flex items-center gap-2 flex-wrap">
                                <PersonChip id={p.user_id} size={20} />
                                <span className="text-sm font-medium num">{dayLabel(p.day)}</span>
                                <span className="text-sm num text-2">{p.start_time.slice(0, 5)} – {p.end_time.slice(0, 5)}</span>
                                <Pill tone="tone-info">{fmtMinutes(p.duration_minutes)}</Pill>
                                <Pill tone="tone-warn">Pending</Pill>
                              </div>
                              <div className="rounded-[var(--radius-sm)] bg-[var(--neutral-bg)] px-2.5 py-1.5 text-sm text-[var(--fg)]">
                                <span className="text-xs font-medium text-muted mr-1.5">Reason:</span>{p.reason}
                              </div>
                              {mine && (
                                <div className="flex items-center gap-1.5 pt-0.5">
                                  <Button size="xs" variant="success" loading={busy === p.id} onClick={() => decidePermission(p, "approved")}><Check size={12} /> Approve</Button>
                                  <Button size="xs" variant="ghost" disabled={busy === p.id} onClick={() => { setPermNoteFor(permNoteFor === p.id ? null : p.id); setPermNote(""); }}><X size={12} /> Decline</Button>
                                </div>
                              )}
                              {permNoteFor === p.id && (
                                <div className="mt-1 flex items-end gap-2">
                                  <Textarea value={permNote} onChange={(e) => setPermNote(e.target.value)} placeholder="Tell them why (optional)" style={{ minHeight: 44 }} className="flex-1" />
                                  <Button size="sm" variant="danger" loading={busy === p.id} onClick={() => decidePermission(p, "rejected", permNote.trim() || undefined)}>Decline</Button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                        {decidedTeamPerms.slice(0, 20).map((p) => (
                          <div key={p.id} className="px-[var(--s4)] py-2.5 text-sm">
                            <div className="flex items-center gap-2 flex-wrap">
                              <PersonChip id={p.user_id} size={18} />
                              <span className="text-xs font-medium num">{dayLabel(p.day)}</span>
                              <span className="text-xs num text-2">{p.start_time.slice(0, 5)} – {p.end_time.slice(0, 5)}</span>
                              <Pill tone="tone-info">{fmtMinutes(p.duration_minutes)}</Pill>
                              <Pill tone={p.status === "cancelled" ? "tone-muted" : APPROVAL_STATUS_TONE[p.status as "pending" | "approved" | "rejected"]}>
                                {p.status === "cancelled" ? "Cancelled" : leaveStatusLabel(p.status as "pending" | "approved" | "rejected")}
                              </Pill>
                              {p.decided_by && p.decided_at && (
                                <span className="text-[11px] text-muted inline-flex items-center gap-1 flex-wrap">by <PersonChip id={p.decided_by} size={13} /> on {fmtDate(p.decided_at)} · {fmtTime(p.decided_at)}</span>
                              )}
                            </div>
                            <div className="mt-1.5 rounded-[var(--radius-sm)] bg-[var(--neutral-bg)] px-2.5 py-1.5 text-sm text-[var(--fg)]">
                              <span className="text-xs font-medium text-muted mr-1.5">Reason:</span>{p.reason}
                            </div>
                            {p.decision_note && <div className="text-[11px] text-muted mt-0.5">{p.decision_note}</div>}
                          </div>
                        ))}
                      </div>
                    )}
                  </Card>
                </div>
              </div>
            </>
          )}
        </div>

        <div className="space-y-[var(--s3)] min-w-0">
          <TeamStrip
            leaves={[...data.mine, ...data.team].filter((l) => l.status === "approved")}
            permissions={data.awayPermissions}
            today={today}
            typeName={typeName}
            typeColor={(l) => typeOf(l)?.color || "var(--warn)"}
          />
          <Card className="overflow-hidden">
            <CardHeader
              title={<span className="inline-flex items-center gap-2"><Sparkles size={15} style={{ color: "var(--holiday)" }} /> Holidays</span>}
              subtitle={
                upcomingHolidays.length
                  ? `${upcomingHolidays.length} coming up`
                  : pastHolidays
                    ? `0 upcoming · ${pastHolidays} passed this year`
                    : "No holidays published yet"
              }
              action={tab !== "holidays" ? <button type="button" className="btn btn-ghost btn-sm" onClick={() => goTab("holidays")}>{hr ? "Manage" : "All"}</button> : undefined}
            />
            {(upcomingHolidays.length > 0 || pastHolidays > 0) && (
              <ul className="px-[var(--s4)] pb-[var(--s4)] space-y-2 border-t pt-[var(--s3)]">
                {(upcomingHolidays.length > 0 ? upcomingHolidays : data.holidays.slice(-5).reverse()).map((h) => {
                  const dt = h.starts_at.slice(0, 10);
                  const passed = dt < today;
                  const [mo, dy] = dayLabel(dt, { month: "short", day: "numeric" }).split(" ");
                  return (
                    <li key={h.id} className={cn("flex items-center gap-2.5 text-sm", passed && "opacity-75")}>
                      <div
                        className="w-9 h-9 rounded-[var(--radius-sm)] border flex flex-col items-center justify-center shrink-0 leading-none"
                        style={
                          passed
                            ? { background: "var(--neutral-bg)", borderColor: "var(--line-strong)", color: "var(--fg-muted)" }
                            : { background: "var(--holiday-bg)", borderColor: "var(--holiday)", color: "var(--holiday)" }
                        }
                      >
                        <span className="text-[9px] font-semibold uppercase">{mo}</span>
                        <span className="text-xs font-bold num mt-0.5">{dy}</span>
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="font-medium truncate">{h.title}</div>
                        <div className="text-[11px] text-muted">{dayLabel(dt, { weekday: "long" })}</div>
                      </div>
                      {passed && <Pill tone="tone-muted">Passed</Pill>}
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>
        </div>
      </div>

      <ApplyLeaveModal open={applyOpen} onClose={() => setApplyOpen(false)} types={data.types} balances={data.balances} tasks={data.tasks} onDone={() => { setApplyOpen(false); announceDataChange("leaves"); router.refresh(); }} />
      <PermissionModal
        open={permOpen}
        onClose={() => setPermOpen(false)}
        maxMinutesDay={data.permissionMaxMinutesDay}
        maxMinutesMonth={data.permissionMaxMinutesMonth}
        usedMinutesMonth={usedPermMinutesMonth}
        onDone={() => { setPermOpen(false); router.refresh(); }}
      />
    </div>
  );
}

function Timeline({ leave, requiresHr }: { leave: LeaveRow; requiresHr: boolean }) {
  const steps = timelineFor(leave, requiresHr);
  return (
    <ol className="flex items-center gap-1 mt-2 flex-wrap">
      {steps.map((s, i) => (
        <li key={s.key} className="flex items-center gap-1">
          <span className={cn("inline-flex items-center gap-1 text-[11px] rounded-full px-2 py-0.5", s.state === "done" ? "tone-success" : s.state === "current" ? "tone-warn" : s.state === "rejected" ? "tone-danger" : "tone-muted")} title={s.note || (s.at ? fmtDate(s.at, true) : undefined)}>
            {s.state === "done" ? <Check size={10} /> : s.state === "rejected" ? <X size={10} /> : s.state === "current" ? <span className="w-1.5 h-1.5 rounded-full bg-current animate-pulse" /> : null}
            {s.label}
          </span>
          {i < steps.length - 1 && <span className="w-3 h-px bg-[var(--line-strong)]" />}
        </li>
      ))}
      {steps.some((s) => s.state === "rejected" && s.note) && <li className="text-[11px] text-muted w-full">{steps.find((s) => s.note)?.note}</li>}
    </ol>
  );
}

function fmtTime12h(t: string) {
  const [hh, mm] = t.slice(0, 5).split(":").map(Number);
  if (Number.isNaN(hh) || Number.isNaN(mm)) return t.slice(0, 5);
  const suffix = hh >= 12 ? "PM" : "AM";
  const h12 = hh % 12 || 12;
  return `${h12}:${String(mm).padStart(2, "0")} ${suffix}`;
}

/** List of approved leaves and approved hourly permissions for today and the next 3 weeks. */
function TeamStrip({
  leaves,
  permissions,
  today,
  typeName,
  typeColor,
}: {
  leaves: LeaveRow[];
  permissions: AwayPermissionRow[];
  today: string;
  typeName: (l: LeaveRow) => string;
  typeColor: (l: LeaveRow) => string;
}) {
  const { people } = useSession();
  const [filter, setFilter] = React.useState<"all" | "leave" | "perm">("all");
  const end = addDays(today, 20);

  const items = React.useMemo(() => {
    type AwayItem =
      | { kind: "leave"; id: string; userId: string; name: string; avatar?: string | null; isToday: boolean; sortDate: string; leave: LeaveRow }
      | { kind: "perm"; id: string; userId: string; name: string; avatar?: string | null; isToday: boolean; sortDate: string; perm: AwayPermissionRow };

    const list: AwayItem[] = [];
    for (const l of leaves) {
      if (l.ends_on < today || l.starts_on > end) continue;
      const person = people.find((p) => p.id === l.user_id);
      list.push({
        kind: "leave",
        id: `l:${l.id}`,
        userId: l.user_id,
        name: person?.full_name || "Employee",
        avatar: person?.avatar_url,
        isToday: today >= l.starts_on && today <= l.ends_on,
        sortDate: l.starts_on < today ? today : l.starts_on,
        leave: l,
      });
    }
    for (const p of permissions) {
      if (p.day < today || p.day > end) continue;
      const person = people.find((x) => x.id === p.user_id);
      list.push({
        kind: "perm",
        id: `p:${p.id}`,
        userId: p.user_id,
        name: person?.full_name || "Employee",
        avatar: person?.avatar_url,
        isToday: p.day === today,
        sortDate: p.day,
        perm: p,
      });
    }
    return list.sort((a, b) => Number(b.isToday) - Number(a.isToday) || a.sortDate.localeCompare(b.sortDate) || a.name.localeCompare(b.name));
  }, [leaves, permissions, today, end, people]);

  const leaveCount = items.filter((x) => x.kind === "leave").length;
  const permCount = items.filter((x) => x.kind === "perm").length;
  const visible = filter === "all" ? items : items.filter((x) => x.kind === filter);
  const todayItems = visible.filter((x) => x.isToday);
  const upcomingItems = visible.filter((x) => !x.isToday);
  const uniquePeople = new Set(items.map((x) => x.userId)).size;

  const renderItem = (item: (typeof items)[number]) => {
    const accent = item.kind === "leave" ? typeColor(item.leave) : "var(--info)";
    return (
      <div
        key={item.id}
        className="relative rounded-[var(--radius-sm)] border bg-[var(--bg)] pl-3 pr-2.5 py-2 overflow-hidden"
      >
        <span className="absolute left-0 top-0 bottom-0 w-1" style={{ background: accent }} />
        <div className="flex items-center gap-2 min-w-0">
          <Avatar name={item.name} src={item.avatar} size={22} />
          <span className="text-sm font-medium truncate flex-1">{item.name}</span>
          {item.kind === "leave" ? (
            <span className="text-[11px] font-semibold num px-1.5 py-0.5 rounded bg-[var(--neutral-bg)] text-[var(--fg-2)] shrink-0">
              {fmtDays(item.leave.days)}d
            </span>
          ) : (
            <span className="text-[11px] font-semibold num px-1.5 py-0.5 rounded tone-info shrink-0">
              {fmtMinutes(item.perm.duration_minutes)}
            </span>
          )}
        </div>
        {item.kind === "leave" ? (
          <div className="mt-1.5 flex items-center justify-between gap-2 text-xs pl-7 flex-wrap">
            <span
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-sm)] font-medium text-[11px]"
              style={{ background: `color-mix(in oklab, ${accent} 14%, var(--bg-elev))`, color: accent }}
            >
              {typeName(item.leave)}{item.leave.half_day ? " · Half day" : ""}
            </span>
            <span className="text-muted num text-[11px]">
              {dayLabel(item.leave.starts_on, { day: "numeric", month: "short" })}
              {item.leave.ends_on !== item.leave.starts_on ? ` – ${dayLabel(item.leave.ends_on, { day: "numeric", month: "short" })}` : ""}
            </span>
          </div>
        ) : (
          <div className="mt-1.5 flex items-center justify-between gap-2 text-xs pl-7 flex-wrap">
            <span className="inline-flex items-center gap-1 text-[11px] font-medium" style={{ color: "var(--info)" }}>
              <Clock size={11} /> {fmtTime12h(item.perm.start_time)} – {fmtTime12h(item.perm.end_time)}
            </span>
            <span className="text-muted num text-[11px]">
              {item.isToday ? "Today" : dayLabel(item.perm.day, { day: "numeric", month: "short" })}
            </span>
          </div>
        )}
      </div>
    );
  };

  return (
    <Card>
      <CardHeader
        title={<span className="inline-flex items-center gap-2"><CalendarDays size={15} className="text-muted" /> Who&apos;s away</span>}
        subtitle={items.length ? `${uniquePeople} ${uniquePeople === 1 ? "person" : "people"} · ${leaveCount} leave · ${permCount} permission` : "Nobody is away in the next 3 weeks"}
      />
      {items.length > 0 && (
        <div className="px-[var(--s3)] pb-[var(--s3)] space-y-2.5 border-t pt-[var(--s2)]">
          <div className="inline-flex rounded-[var(--radius-sm)] border overflow-hidden w-full" role="group" aria-label="Filter who is away">
            {([
              ["all", `All (${items.length})`],
              ["leave", `Leave (${leaveCount})`],
              ["perm", `Permissions (${permCount})`],
            ] as const).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => setFilter(k)}
                className={cn(
                  "flex-1 h-7 text-[11px] transition-colors",
                  filter === k ? "bg-[var(--brand)] text-white font-medium" : "bg-[var(--bg)] text-muted hover:text-[var(--fg)]"
                )}
              >
                {lbl}
              </button>
            ))}
          </div>
          {visible.length === 0 ? (
            <div className="text-xs text-muted text-center py-3">Nothing in this filter</div>
          ) : (
            <div className="space-y-3 max-h-[420px] overflow-y-auto pr-0.5">
              {todayItems.length > 0 && (
                <div className="space-y-1.5">
                  <div className="eyebrow text-[10px] px-0.5">Today</div>
                  <div className="space-y-1.5">{todayItems.map(renderItem)}</div>
                </div>
              )}
              {upcomingItems.length > 0 && (
                <div className="space-y-1.5">
                  <div className="eyebrow text-[10px] px-0.5">Upcoming (next 3 weeks)</div>
                  <div className="space-y-1.5">{upcomingItems.map(renderItem)}</div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
