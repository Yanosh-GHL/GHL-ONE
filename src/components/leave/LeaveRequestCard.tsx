"use client";

import * as React from "react";
import { PersonChip } from "@/components/tasks/TaskBits";
import { Pill } from "@/components/ui";
import { useSession } from "@/components/providers/SessionProvider";
import { APPROVAL_STATUS_TONE, cn, fmtDate } from "@/lib/utils";
import { istDay } from "@/components/attendance/attendanceUtils";
import { fmtDays, leaveStatusLabel, leaveWithdrawn, type Balance, type LeaveRow, type LeaveType } from "./leaveUtils";

export type Overlap = { name: string; from: string; to: string; pending: boolean };

type HandoverJson = { backup_user_id?: string; notes?: string; items?: { title?: string }[] } | null;

const dayNum = (d: string) => { const [y, m, dd] = d.split("-").map(Number); return Date.UTC(y, m - 1, dd) / 86400000; };

/**
 * One leave request with everything a reviewer needs before deciding: who, which leave type (coloured),
 * the dates and length, the full reason, the balance before and after, who approved it and what they said,
 * the handover and who else is off. Used for the pending queue and, compact, for past decisions.
 */
export function LeaveRequestCard({ leave, type, balance, overlaps, compact, stage, reasonPrivate, viewerDecides, children }: {
  leave: LeaveRow;
  type?: LeaveType;
  balance?: Balance;
  overlaps?: Overlap[];
  compact?: boolean;
  /** The viewer is not allowed to read the reason (it is private to the employee, their managers and HR). */
  reasonPrivate?: boolean;
  /** This viewer is the person whose decision the request is waiting for. */
  viewerDecides?: boolean;
  /** Which step is waiting, for a pending request. */
  stage?: "manager" | "hr" | null;
  /** Actions (approve / decline / impact), rendered at the bottom. */
  children?: React.ReactNode;
}) {
  const { people, departments } = useSession();
  const person = people.find((p) => p.id === leave.user_id);
  const dept = departments.find((d) => d.id === person?.department_id);
  const manager = people.find((p) => p.id === leave.manager_id);
  const typeLabel = type?.name || leave.kind.replace(/_/g, " ");
  const color = type?.color || "var(--fg-muted)";
  const withdrawn = leaveWithdrawn(leave);
  const pending = leave.status === "pending";

  const range = `${fmtDate(leave.starts_on)}${leave.ends_on !== leave.starts_on ? ` → ${fmtDate(leave.ends_on)}` : ""}`;
  const submittedDay = istDay(leave.created_at);
  const notice = Math.round(dayNum(leave.starts_on) - dayNum(submittedDay));
  const noticeText = notice <= 0 ? "same day or after the fact" : `${notice} day${notice === 1 ? "" : "s"}' notice`;

  // The person who approved or declined, named beside the status. For a type that needs HR as well, both steps.
  const decider = people.find((p) => p.id === leave.decided_by);
  const managerName = manager?.full_name;
  const byText = (() => {
    if (withdrawn || pending) return null;
    if (leave.status === "approved" && type?.requires_hr && leave.hr_decision === "approved" && managerName && decider && decider.id !== manager?.id) return `by ${managerName} (manager) and ${decider.full_name} (HR)`;
    const who = decider?.full_name || managerName;
    return who ? `by ${who}` : null;
  })();
  const finalNote = !pending && !withdrawn ? (leave.decision_note || leave.manager_note || "").trim() : "";

  const reason = leave.note?.trim();
  const handover = leave.handover as HandoverJson;
  const backup = people.find((p) => p.id === handover?.backup_user_id);
  const handoverCount = Array.isArray(handover?.items) ? handover!.items!.length : 0;

  // After this request: only meaningful while it is still pending (the balance counts approved leave as used).
  const rem = balance?.remaining == null ? null : Number(balance.remaining);
  const days = Number(leave.days ?? 0);
  const after = rem == null ? null : rem - days;

  return (
    <div className="rounded-[var(--radius)] border bg-[var(--bg-elev)] px-[var(--s4)] py-[var(--s3)] space-y-2.5 shadow-sm">
      {/* who + what */}
      <div className="flex items-center gap-2 flex-wrap">
        <PersonChip id={leave.user_id} size={24} />
        {dept && <span className="text-[11px] text-muted">{dept.name}</span>}
        <span className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium border" style={{ borderColor: color, background: `color-mix(in oklab, ${color} 14%, var(--bg-elev))` }}>
          <span className="w-2 h-2 rounded-full" style={{ background: color }} />{typeLabel}
        </span>
        {withdrawn ? <Pill tone="tone-muted">Cancelled by employee</Pill> : !pending ? <><Pill tone={APPROVAL_STATUS_TONE[leave.status]}>{leaveStatusLabel(leave.status)}</Pill>{byText && <span className="text-xs text-2">{byText}</span>}</> : <Pill tone={viewerDecides ? "tone-warn" : stage === "hr" ? "tone-violet" : "tone-info"}>{viewerDecides ? "Pending approval" : stage === "hr" ? "Waiting for HR" : "Waiting for manager’s approval"}</Pill>}
      </div>

      {/* when */}
      <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-1.5 text-sm">
        <div className="min-w-0"><dt className="eyebrow">Dates</dt><dd className="num">{range}</dd></div>
        <div className="min-w-0"><dt className="eyebrow">Length</dt><dd className="num">{leave.half_day ? (leave.half_day_part ? `${leave.half_day_part === "first" ? "First" : "Second"} half` : "Half day") : `${fmtDays(leave.days)} working day${Number(leave.days) === 1 ? "" : "s"}`}</dd></div>
        <div className="min-w-0"><dt className="eyebrow">Submitted</dt><dd className="num">{fmtDate(leave.created_at, true)}</dd><dd className="text-[11px] text-muted">{noticeText}</dd></div>
        {!compact && (
          <div className="min-w-0">
            <dt className="eyebrow">{typeLabel} balance</dt>
            {rem == null ? <dd className="text-muted">{balance ? "No cap" : "—"}</dd> : (
              <>
                <dd className="num">{fmtDays(rem)} of {fmtDays(Number(balance?.allocated))} left</dd>
                {pending && after != null && <dd className={cn("text-[11px] num", after < 0 ? "text-danger" : "text-muted")}>{after < 0 ? `${fmtDays(Math.abs(after))} over the balance` : `${fmtDays(after)} left after this`}</dd>}
              </>
            )}
          </div>
        )}
      </dl>

      {/* when it was decided */}
      {!pending && leave.decided_at && (
        <div className="text-xs text-2">
          <span className="eyebrow mr-1.5">{withdrawn ? "Withdrawn" : leaveStatusLabel(leave.status)}</span>
          <span className="num">{fmtDate(leave.decided_at, true)}</span>
        </div>
      )}

      {/* why */}
      <div className="rounded-[var(--radius-sm)] border px-3 py-2">
        <div className="eyebrow mb-0.5">Reason</div>
        {reason ? <div className="text-sm whitespace-pre-wrap break-words">{reason}</div> : <div className="text-sm text-muted">{reasonPrivate ? "Private — only HR and the employee’s managers can read the reason" : "No reason given"}</div>}
      </div>

      {/* who decided what */}
      {!withdrawn && pending && (
        <ul className="text-xs space-y-1">
          <li className="flex items-start gap-1.5 flex-wrap">
            <span className="text-muted w-[60px] shrink-0">Manager</span>
            <span className="min-w-0">
              {manager ? manager.full_name : "Not assigned"}
              {leave.manager_decision ? <> · <b className={leave.manager_decision === "approved" ? "text-[var(--success)]" : "text-danger"}>{leaveStatusLabel(leave.manager_decision)}</b></> : <> · <span className="text-muted">waiting</span></>}
              {leave.manager_note && <span className="text-muted"> — “{leave.manager_note}”</span>}
            </span>
          </li>
          {type?.requires_hr && (
            <li className="flex items-start gap-1.5 flex-wrap">
              <span className="text-muted w-[60px] shrink-0">HR</span>
              <span className="min-w-0">
                {leave.hr_decision ? <b className={leave.hr_decision === "approved" ? "text-[var(--success)]" : "text-danger"}>{leaveStatusLabel(leave.hr_decision)}</b> : <span className="text-muted">{leave.manager_decision === "approved" ? "waiting for HR" : "after the manager"}</span>}
                {leave.hr_decision && leave.decision_note && <span className="text-muted"> — “{leave.decision_note}”</span>}
              </span>
            </li>
          )}
          {!type?.requires_hr && leave.status !== "pending" && leave.decision_note && leave.decision_note !== leave.manager_note && (
            <li className="flex items-start gap-1.5"><span className="text-muted w-[60px] shrink-0">Note</span><span className="min-w-0">“{leave.decision_note}”</span></li>
          )}
        </ul>
      )}

      {finalNote && <div className="text-xs text-muted">Note: “{finalNote}”</div>}

      {/* Shown on decided cards too: HR reads the handover after the manager approves. */}
      {(backup || handoverCount > 0 || handover?.notes) && (
        <div className="text-xs rounded-[var(--radius-sm)] border px-3 py-2 space-y-1">
          <div>
            <span className="eyebrow mr-1.5">Handover</span>
            {backup ? <>to <b>{backup.full_name}</b></> : null}
            {handoverCount > 0 ? <> · {handoverCount} task{handoverCount === 1 ? "" : "s"}</> : null}
            {handover?.notes ? <span className="text-muted"> — {handover.notes}</span> : null}
          </div>
          {handoverCount > 0 && (
            <ul className="list-disc pl-4 text-2">
              {handover!.items!.map((it, i) => <li key={i}>{it.title || "Task"}</li>)}
            </ul>
          )}
        </div>
      )}
      {!compact && overlaps && overlaps.length > 0 && (
        <div className="text-xs rounded-[var(--radius-sm)] tone-warn px-2.5 py-1.5">
          <b>Also off in the same team:</b> {overlaps.map((o) => `${o.name} (${fmtDate(o.from)}${o.to !== o.from ? ` → ${fmtDate(o.to)}` : ""}${o.pending ? ", pending" : ""})`).join(", ")}
        </div>
      )}

      {children}
    </div>
  );
}
