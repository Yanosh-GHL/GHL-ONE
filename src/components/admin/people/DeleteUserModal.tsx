"use client";

/**
 * Delete user — two options, one dialog (schema 0080).
 *
 *   Remove person, keep records  → remove_user_keep_records  (people.delete)
 *   Erase person and their data  → erase_user                (people.erase)
 *
 * Everything shown here comes from `user_removal_check`, and both actions re-run that same check
 * in the database — so a refusal the admin can see is exactly the refusal Postgres enforces, and
 * the buttons below are a courtesy, never the control.
 */

import * as React from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Archive, Trash2, UserX } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Button, Field, Input, Modal, Spinner, Textarea, useToast } from "@/components/ui";
import { PersonPicker } from "@/components/pickers";
import { cn } from "@/lib/utils";

type Counts = Record<string, number>;
type Check = {
  person: { id: string; name: string; email: string; manager_id: string | null };
  work: Counts;
  work_total: number;
  retained: Counts;
  retained_total: number;
  storage_objects: number | null;
  remove_blockers: string[];
  erase_blockers: string[];
  /** Erasing would delete records that may have to be kept; a Super Admin may confirm past it (0081). */
  retention_warning?: string | null;
};
type Mode = "remove" | "erase";

const WORK_LABEL: Record<string, string> = {
  tasks: "open tasks", projects: "projects they own", approvals: "approvals waiting on them",
  help: "help requests they own", channels: "groups they own", files: "files they own", reports: "direct reports",
};
const KEPT_LABEL: Record<string, string> = {
  attendance_days: "attendance days", attendance_events: "clock-in/out events", leaves: "leave requests",
  time_entries: "timesheet entries", hr_documents: "HR documents", requests: "expense / other requests",
};

export function DeleteUserModal({ userId, onClose }: { userId: string | null; onClose: () => void }) {
  return userId ? <DeleteUserForm key={userId} userId={userId} onClose={onClose} /> : null;
}

function DeleteUserForm({ userId, onClose }: { userId: string; onClose: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const [check, setCheck] = React.useState<Check | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [mode, setMode] = React.useState<Mode>("remove");
  const [transferTo, setTransferTo] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [confirmName, setConfirmName] = React.useState("");
  const [overrideRetention, setOverrideRetention] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [done, setDone] = React.useState<string | null>(null);

  React.useEffect(() => {
    let live = true;
    createClient().rpc("user_removal_check", { p_user: userId }).then(({ data, error }) => {
      if (!live) return;
      if (error) { setLoadError(error.message); return; }
      const c = data as unknown as Check;
      setCheck(c);
      if (c.person.manager_id) setTransferTo(c.person.manager_id);
    });
    return () => { live = false; };
  }, [userId]);

  const blockers = check ? (mode === "erase" ? check.erase_blockers : check.remove_blockers) : [];
  const needsTransfer = (check?.work_total ?? 0) > 0;
  const nameOk = !!check && confirmName.trim().toLowerCase() === check.person.name.trim().toLowerCase();
  const retentionWarning = mode === "erase" ? check?.retention_warning || null : null;
  const ready = !!check && blockers.length === 0 && reason.trim().length >= 12 && (!needsTransfer || !!transferTo) && nameOk
    && (!retentionWarning || overrideRetention);

  async function run() {
    if (!check || !ready) return;
    setBusy(true);
    const sb = createClient();
    if (mode === "remove") {
      const { error } = await sb.rpc("remove_user_keep_records", { p_user: userId, p_transfer_to: transferTo || undefined, p_reason: reason.trim() });
      setBusy(false);
      if (error) { toast.push(error.message, "danger"); return; }
      setDone(`${check.person.name} can no longer sign in. Their records are kept${needsTransfer ? " and their open work has moved" : ""}.`);
    } else {
      const { data, error } = await sb.rpc("erase_user", { p_user: userId, p_transfer_to: transferTo || undefined, p_reason: reason.trim(), p_confirm_name: confirmName.trim(), p_override_retention: !!retentionWarning && overrideRetention });
      if (error) { setBusy(false); toast.push(error.message, "danger"); return; }
      // Files cannot be deleted from SQL; remove them here under this admin's own session.
      const storage = ((data as unknown as { storage?: { bucket: string; name: string }[] })?.storage) || [];
      const byBucket = new Map<string, string[]>();
      for (const o of storage) byBucket.set(o.bucket, [...(byBucket.get(o.bucket) || []), o.name]);
      let left = 0;
      for (const [bucket, names] of byBucket) {
        const { data: removed, error: e } = await sb.storage.from(bucket).remove(names);
        left += e ? names.length : names.length - (removed?.length ?? 0);
      }
      setBusy(false);
      setDone(`${check.person.name} and their personal data were permanently deleted.` +
        (left > 0 ? ` ${left} stored file(s) could not be removed with your access — remove them from Supabase Storage.` : ""));
    }
    router.refresh();
  }

  const footer = done ? (
    <Button variant="primary" onClick={onClose}>Done</Button>
  ) : (
    <>
      <Button variant="ghost" onClick={onClose}>Cancel</Button>
      <Button variant="danger" onClick={run} loading={busy} disabled={!ready}>
        {mode === "erase" ? <><Trash2 size={15} /> Erase permanently</> : <><UserX size={15} /> Remove person</>}
      </Button>
    </>
  );

  return (
    <Modal open onClose={busy ? () => {} : onClose} title={check ? `Delete ${check.person.name}` : "Delete user"} width={560} footer={footer}>
      {done ? (
        <p className="text-sm">{done}</p>
      ) : loadError ? (
        <p className="text-sm text-danger">{loadError}</p>
      ) : !check ? (
        <div className="flex justify-center py-6"><Spinner /></div>
      ) : (
        <div className="space-y-3">
          <div className="text-xs text-muted truncate">{check.person.email}</div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2" role="radiogroup" aria-label="How to delete">
            <Choice active={mode === "remove"} onClick={() => setMode("remove")} icon={<Archive size={16} />} title="Remove person, keep records"
              hint="They can no longer sign in. Attendance, leave, tasks, projects and history stay." />
            <Choice active={mode === "erase"} onClick={() => setMode("erase")} icon={<Trash2 size={16} />} title="Erase person and their data" danger
              hint="Deletes the account and their personal data. Shared work stays without their name. Cannot be undone." />
          </div>

          <ImpactList title="Moves to the person you choose" counts={check.work} labels={WORK_LABEL} empty="No open work or direct reports." />
          <ImpactList
            title={mode === "erase" ? "Records that must be kept" : "Records kept"}
            counts={check.retained} labels={KEPT_LABEL} empty="No attendance, leave or HR records." />
          {mode === "erase" && check.storage_objects ? (
            <div className="text-xs text-muted">{check.storage_objects} stored file(s) of theirs will be deleted.</div>
          ) : null}

          {blockers.length > 0 ? (
            <div className="card tone-danger p-3 space-y-1">
              {blockers.map((b) => <div key={b} className="text-sm flex gap-2"><AlertTriangle size={14} className="shrink-0 mt-0.5" />{b}</div>)}
            </div>
          ) : (
            <>
              {needsTransfer && (
                <Field label="Hand their work and direct reports to">
                  <PersonPicker value={transferTo} onChange={setTransferTo} allowEmpty={false} excludeIds={[userId]} placeholder="Choose a colleague" />
                </Field>
              )}
              {retentionWarning && (
                <label className="card tone-danger p-3 flex gap-2 items-start text-sm cursor-pointer">
                  <input type="checkbox" checked={overrideRetention} onChange={(e) => setOverrideRetention(e.target.checked)} className="mt-0.5 accent-[var(--danger)]" />
                  <span>
                    {retentionWarning} <b>I confirm these records do not need to be kept</b> (for example a test account, or HR/legal have agreed). They will be deleted too, and this is recorded in the audit log.
                  </span>
                </label>
              )}
              <Field label="Reason (kept in the audit log)">
                <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} placeholder="e.g. Left the company on 30 Nov 2026" />
              </Field>
              <div className={cn("card p-3 text-sm", mode === "erase" ? "tone-danger" : "tone-warn")}>
                {mode === "erase"
                  ? <>This <b>permanently deletes</b> {check.person.name}&apos;s account and personal data. It cannot be undone.</>
                  : <>{check.person.name} will be signed out everywhere and can never sign in with this account again. Their records stay.</>}
              </div>
              <Field label={`Type “${check.person.name}” to confirm`}>
                <Input value={confirmName} onChange={(e) => setConfirmName(e.target.value)} autoComplete="off" />
              </Field>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}

function Choice({ active, onClick, icon, title, hint, danger }: { active: boolean; onClick: () => void; icon: React.ReactNode; title: string; hint: string; danger?: boolean }) {
  return (
    <button type="button" role="radio" aria-checked={active} onClick={onClick}
      className={cn("card text-left p-3 min-w-0 transition-colors", active && (danger ? "border-[var(--danger)]" : "border-[var(--brand)]"))}>
      <div className={cn("flex items-center gap-2 text-sm font-medium", danger && "text-danger")}>{icon}{title}</div>
      <div className="text-xs text-muted mt-1">{hint}</div>
    </button>
  );
}

function ImpactList({ title, counts, labels, empty }: { title: string; counts: Counts; labels: Record<string, string>; empty: string }) {
  const rows = Object.entries(counts).filter(([, n]) => Number(n) > 0);
  return (
    <div>
      <div className="eyebrow mb-1">{title}</div>
      {rows.length === 0 ? <div className="text-xs text-muted">{empty}</div> : (
        <ul className="text-sm space-y-0.5">
          {rows.map(([k, n]) => <li key={k}><span className="num font-medium">{n}</span> {labels[k] || k}</li>)}
        </ul>
      )}
    </div>
  );
}
