"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Check, Clock, X } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Button, Field, Input, Pill, Select, useToast } from "@/components/ui";
import { fmtMinutes, istDay, addDays } from "@/components/attendance/attendanceUtils";

type Hours = { start: string; end: string };
type Info = Hours & {
  team: string;
  rule: { minutes: number; default_start: string; earliest: string; latest: string };
  upcoming: (Hours & { from: string }) | null;
  pending: (Hours & { id: string; from: string; note: string | null }) | null;
  can_set: boolean;
  can_decide: boolean;
};

const toMins = (t: string) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
const hhmm = (v: number) => `${String(Math.floor(v / 60)).padStart(2, "0")}:${String(v % 60).padStart(2, "0")}`;
/** "18:00" → "6:00 PM" */
export const time12 = (t: string) => { const [h, m] = t.split(":").map(Number); return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`; };
const range = (x: Hours) => `${time12(x.start)} – ${time12(x.end)}`;
const dayText = (d: string) => new Intl.DateTimeFormat("en-IN", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" }).format(new Date(`${d}T00:00:00Z`));

/**
 * A person's working hours: pick the start, the end follows from the team's duration. HR and
 * administrators set it; everyone else asks for a change (0109). The database decides both.
 * It sits inside the profile form, so every button here is type="button".
 */
export function WorkHours({ userId, self }: { userId: string; self: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [info, setInfo] = React.useState<Info | null>(null);
  const [tick, setTick] = React.useState(0);
  const [open, setOpen] = React.useState(false);
  const [start, setStart] = React.useState("");
  const [from, setFrom] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    let alive = true;
    createClient().rpc("work_schedule_info", { p_user: userId }).then(({ data }) => { if (alive) setInfo((data as Info | null) ?? null); });
    return () => { alive = false; };
  }, [userId, tick]);

  if (!info) return null;

  const today = istDay();
  const earliestDay = info.can_set ? today : addDays(today, 1);
  const options: string[] = [];
  for (let v = toMins(info.rule.earliest); v <= toMins(info.rule.latest); v += 30) options.push(hhmm(v));
  const endFor = (s: string) => hhmm(toMins(s) + info.rule.minutes);

  async function run(action: () => PromiseLike<{ error: { message: string } | null }>, done: string) {
    setBusy(true);
    try {
      const { error } = await action();
      if (error) return toast.push(error.message, "danger");
      toast.push(done, "success");
      setOpen(false);
      setTick((t) => t + 1);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  function begin() {
    setStart(options.includes(info!.start) ? info!.start : info!.rule.default_start);
    setFrom(addDays(today, 1));
    setOpen(true);
  }

  function submit() {
    if (!start || !from || from < earliestDay) return toast.push("Choose a start time and a date", "danger");
    const db = createClient();
    if (info!.can_set) return run(() => db.rpc("set_work_schedule", { p_user: userId, p_start: start, p_from: from }), "Working hours saved");
    return run(() => db.rpc("request_schedule_change", { p_start: start, p_from: from }), "Sent for approval");
  }

  const pending = info.pending;
  return (
    <div className="space-y-2 text-sm">
      <div className="flex items-center gap-2 flex-wrap">
        <Clock size={14} className="text-muted shrink-0" />
        <span className="num font-medium">{range(info)}</span>
        <span className="text-xs text-muted">{fmtMinutes(toMins(info.end) - toMins(info.start))} · {info.team}</span>
        {!open && (info.can_set || (self && !pending)) && <Button type="button" size="xs" variant="ghost" onClick={begin}>{info.can_set ? "Change" : "Request change"}</Button>}
      </div>

      {info.upcoming && <div className="text-xs text-muted">From {dayText(info.upcoming.from)}: {range({ start: info.upcoming.start.slice(0, 5), end: info.upcoming.end.slice(0, 5) })}</div>}

      {pending && (
        <div className="rounded-[var(--radius-sm)] border p-2 space-y-1.5">
          <div className="flex items-center justify-between gap-2"><span className="text-xs">Requested change</span><Pill tone="tone-warn">Pending</Pill></div>
          <div className="num">{range({ start: pending.start.slice(0, 5), end: pending.end.slice(0, 5) })}</div>
          <div className="text-xs text-muted">From {dayText(pending.from)}{pending.note ? ` · ${pending.note}` : ""}</div>
          {info.can_decide && (
            <div className="flex gap-2">
              <Button type="button" size="xs" variant="primary" loading={busy} onClick={() => run(() => createClient().rpc("decide_schedule_change", { p_id: pending.id, p_approve: true }), "Approved")}><Check size={12} /> Approve</Button>
              <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={() => run(() => createClient().rpc("decide_schedule_change", { p_id: pending.id, p_approve: false }), "Declined")}><X size={12} /> Decline</Button>
            </div>
          )}
          {self && <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={() => run(() => createClient().rpc("cancel_schedule_request", { p_id: pending.id }), "Request withdrawn")}>Withdraw</Button>}
        </div>
      )}

      {open && (
        <div className="rounded-[var(--radius-sm)] border p-2.5 space-y-2" onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }}>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Start time">
              <Select value={start} onChange={(e) => setStart(e.target.value)}>
                {options.map((o) => <option key={o} value={o}>{time12(o)}</option>)}
              </Select>
            </Field>
            <Field label="Effective from"><Input type="date" value={from} min={earliestDay} onChange={(e) => setFrom(e.target.value)} /></Field>
          </div>
          {start && <div className="text-xs text-muted">Ends {time12(endFor(start))} ({fmtMinutes(info.rule.minutes)}, {info.team}). Earlier days keep their old hours.</div>}
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="button" size="sm" variant="primary" loading={busy} onClick={submit}>{info.can_set ? "Save hours" : "Request change"}</Button>
          </div>
        </div>
      )}
    </div>
  );
}
