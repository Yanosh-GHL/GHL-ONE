"use client";

import * as React from "react";
import { AlertTriangle, Clock } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Button, Field, Input, Modal, Pill, Textarea, useToast } from "@/components/ui";
import { useSession } from "@/components/providers/SessionProvider";
import { announceDataChange } from "@/components/providers/LiveDataProvider";
import { fmtMinutes, istDay } from "@/components/attendance/attendanceUtils";

function diffMinutes(from: string, to: string): number {
  const [h1, m1] = from.split(":").map(Number);
  const [h2, m2] = to.split(":").map(Number);
  if ([h1, m1, h2, m2].some(Number.isNaN)) return 0;
  return (h2 * 60 + m2) - (h1 * 60 + m1);
}

export function PermissionModal({
  open,
  onClose,
  maxMinutesDay = 180,
  maxMinutesMonth = 360,
  usedMinutesMonth = 0,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  maxMinutesDay?: number;
  maxMinutesMonth?: number;
  usedMinutesMonth?: number;
  onDone: () => void;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={<span className="inline-flex items-center gap-2"><Clock size={15} className="text-muted" /> Request hourly permission</span>}
      width={520}
    >
      {open && (
        <PermissionForm
          maxMinutesDay={maxMinutesDay}
          maxMinutesMonth={maxMinutesMonth}
          usedMinutesMonth={usedMinutesMonth}
          onClose={onClose}
          onDone={onDone}
        />
      )}
    </Modal>
  );
}

function PermissionForm({
  maxMinutesDay,
  maxMinutesMonth,
  usedMinutesMonth,
  onClose,
  onDone,
}: {
  maxMinutesDay: number;
  maxMinutesMonth: number;
  usedMinutesMonth: number;
  onClose: () => void;
  onDone: () => void;
}) {
  const { profile } = useSession();
  const toast = useToast();
  const today = istDay();
  const [day, setDay] = React.useState(today);
  const [startTime, setStartTime] = React.useState("14:00");
  const [endTime, setEndTime] = React.useState("16:00");
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  const mins = diffMinutes(startTime, endTime);
  const validRange = mins > 0;
  const overDay = validRange && mins > maxMinutesDay;
  const overMonth = validRange && (usedMinutesMonth + mins) > maxMinutesMonth;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!validRange) return toast.push("End time must be after start time", "danger");
    if (overDay) return toast.push(`Maximum ${fmtMinutes(maxMinutesDay)} per day — use half-day leave for longer absences`, "danger");
    if (reason.trim().length < 5) return toast.push("Please provide a short reason (at least 5 characters)", "danger");

    setBusy(true);
    const { error } = await createClient().from("hourly_permissions").insert({
      org_id: profile.org_id!,
      user_id: profile.id,
      day,
      start_time: startTime,
      end_time: endTime,
      duration_minutes: mins,
      reason: reason.trim(),
    });
    setBusy(false);
    if (error) return toast.push(error.message, "danger");
    toast.push("Hourly permission sent to your manager", "success");
    announceDataChange("hourly_permissions");
    onDone();
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <Field label="Date">
        <Input type="date" value={day} onChange={(e) => setDay(e.target.value)} required />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="From">
          <Input type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} required />
        </Field>
        <Field label="To">
          <Input type="time" value={endTime} onChange={(e) => setEndTime(e.target.value)} required />
        </Field>
      </div>
      <div className="flex items-center gap-2 flex-wrap text-xs">
        <Pill tone={validRange && !overDay ? "tone-info" : "tone-danger"} size="lg">
          <Clock size={11} /> {validRange ? fmtMinutes(mins) : "Invalid range"}
        </Pill>
        <Pill tone="tone-neutral" size="lg">
          {fmtMinutes(usedMinutesMonth)} / {fmtMinutes(maxMinutesMonth)} used this month
        </Pill>
        {overDay && (
          <span className="text-danger inline-flex items-center gap-1">
            <AlertTriangle size={12} /> Exceeds daily limit ({fmtMinutes(maxMinutesDay)}) — consider half-day leave.
          </span>
        )}
        {!overDay && overMonth && (
          <span className="text-warn inline-flex items-center gap-1">
            <AlertTriangle size={12} /> Exceeds monthly allowance ({fmtMinutes(maxMinutesMonth)}).
          </span>
        )}
      </div>
      <Field label="Reason">
        <Textarea
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          style={{ minHeight: 60 }}
          placeholder="e.g. Doctor appointment, bank visit, personal errand"
          required
        />
      </Field>
      <div className="flex items-center justify-end gap-2 pt-1">
        <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="primary" loading={busy} disabled={!validRange || overDay}>Submit request</Button>
      </div>
    </form>
  );
}
