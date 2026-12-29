"use client";

import * as React from "react";
import { AlertTriangle, Clock } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Button, Field, Input, Modal, Pill, Textarea, useToast } from "@/components/ui";
import { useSession } from "@/components/providers/SessionProvider";
import { announceDataChange } from "@/components/providers/LiveDataProvider";
import { fmtMinutes, istDay } from "@/components/attendance/attendanceUtils";
import { useMyShift } from "@/components/attendance/useWorkingDays";

/** "18:00" → "6:00 PM" */
function time12(t: string) {
  const [h, m] = t.split(":").map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`;
}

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
  // The person's own hours on the date asked for; the database refuses anything outside them (0108/0109).
  const currentShift = useMyShift();
  const [schedules, setSchedules] = React.useState<{ effective_from: string; start_time: string; end_time: string }[]>([]);
  React.useEffect(() => {
    let alive = true;
    createClient().from("work_schedules").select("effective_from,start_time,end_time").eq("user_id", profile.id).order("effective_from", { ascending: false }).then(({ data }) => {
      if (alive) setSchedules(data || []);
    });
    return () => { alive = false; };
  }, [profile.id]);
  const dated = schedules.find((x) => x.effective_from <= day);
  const myShift = dated ? { start: dated.start_time.slice(0, 5), end: dated.end_time.slice(0, 5) } : currentShift;
  const outsideShift = !!myShift && myShift.start < myShift.end && validRange && (startTime < myShift.start || endTime > myShift.end);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!validRange) return toast.push("End time must be after start time", "danger");
    if (overDay) return toast.push(`Maximum ${fmtMinutes(maxMinutesDay)} per day — use half-day leave for longer absences`, "danger");
    if (outsideShift && myShift) return toast.push(`Choose a time within your shift, ${time12(myShift.start)} to ${time12(myShift.end)}`, "danger");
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
      {myShift && (
        <div className={outsideShift ? "text-xs text-danger" : "text-xs text-muted"}>
          Your hours on this date are {time12(myShift.start)} to {time12(myShift.end)}.{outsideShift ? " Choose a time inside it." : ""}
        </div>
      )}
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
        <Button type="submit" variant="primary" loading={busy} disabled={!validRange || overDay || outsideShift}>Submit request</Button>
      </div>
    </form>
  );
}
