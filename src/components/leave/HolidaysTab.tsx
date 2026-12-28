"use client";

import * as React from "react";
import Link from "next/link";
import { CalendarPlus, ChevronLeft, ChevronRight, PartyPopper, Pencil, Trash2 } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Button, Card, CardHeader, EmptyState, Field, Input, Modal, Pill, Skeleton, Textarea, useToast } from "@/components/ui";
import { cn } from "@/lib/utils";
import { announceDataChange, onData } from "@/components/providers/LiveDataProvider";
import { dayLabel, isoWeekday, istDay } from "@/components/attendance/attendanceUtils";
import { MAX_RANGE_DAYS, datesBetween, summariseImpact, untilLabel, type CompanyHoliday, type HolidayImpact } from "./holidayUtils";

/*
  Company holidays. Everyone in the company sees the list (so nobody is surprised by a closed office);
  people with `holidays.manage` (HR) can add, change and remove them. The controls are a courtesy — the
  policies on company_holidays are the control, and every write is read back, because an RLS-refused
  UPDATE or DELETE matches zero rows and raises nothing.

  A holiday is never written into anybody's attendance. The database derives "not absent" from this
  list, so moving or removing a holiday rewrites no attendance and cannot touch a clock-in, a reported
  absence or a manager's correction.
*/

type Draft = { id?: string; from: string; to: string; name: string; description: string };
type LegacyEvent = { id: string; title: string; description: string | null; starts_at: string; ends_at: string | null };

function errorText(e: { code?: string; message: string }) {
  return e.code === "23505" ? "One of those dates is already a company holiday." : e.message;
}

/** First and last day of a legacy calendar entry. An end exactly at midnight is the day AFTER it ends. */
function legacySpan(ev: LegacyEvent) {
  const start = istDay(ev.starts_at);
  if (!ev.ends_at) return { start, end: start };
  const end = istDay(ev.ends_at);
  const midnight = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(ev.ends_at)) === "00:00:00";
  const last = midnight && end > start ? new Date(Date.parse(`${end}T00:00:00Z`) - 86400000).toISOString().slice(0, 10) : end;
  return { start, end: last < start ? start : last };
}

/* ---------------------------------------------------------------- the tab */
export function HolidaysTab({ onChanged }: { onChanged?: () => void } = {}) {
  const toast = useToast();
  const toastRef = React.useRef(toast);
  React.useEffect(() => { toastRef.current = toast; });
  const today = istDay();
  const [year, setYear] = React.useState(Number(today.slice(0, 4)));
  const [loaded, setLoaded] = React.useState<{ year: number; rows: CompanyHoliday[] } | null>(null);
  const [version, setVersion] = React.useState(0);
  const [canManage, setCanManage] = React.useState(false);
  const [draft, setDraft] = React.useState<Draft | null>(null);
  const [removing, setRemoving] = React.useState<CompanyHoliday | null>(null);
  const [legacy, setLegacy] = React.useState<LegacyEvent[]>([]);
  const [busy, setBusy] = React.useState(false);
  const rows = loaded && loaded.year === year ? loaded.rows : null;
  // Somebody else (another HR person, another tab) changed the list: reload it.
  React.useEffect(() => onData(["company_holidays"], () => setVersion((v) => v + 1)), []);
  const refresh = () => { setVersion((v) => v + 1); announceDataChange("company_holidays"); onChanged?.(); };

  React.useEffect(() => {
    let alive = true;
    createClient().rpc("can_manage_holidays").then(({ data }) => { if (alive) setCanManage(data === true); });
    return () => { alive = false; };
  }, []);

  React.useEffect(() => {
    let alive = true;
    createClient().from("company_holidays").select("id,day,name,description").gte("day", `${year}-01-01`).lte("day", `${year}-12-31`).order("day")
      .then(({ data, error }) => {
        if (!alive) return;
        if (error) { toastRef.current.push(error.message, "danger"); setLoaded({ year, rows: [] }); return; }
        setLoaded({ year, rows: (data || []) as CompanyHoliday[] });
      });
    return () => { alive = false; };
  }, [year, version]);

  /* Holidays that exist only as plain calendar entries (kind "holiday"), from before this list existed. */
  React.useEffect(() => {
    if (!canManage) return;
    let alive = true;
    const supabase = createClient();
    Promise.all([
      supabase.from("calendar_events").select("id,title,description,starts_at,ends_at").eq("kind", "holiday").is("user_id", null).order("starts_at"),
      supabase.from("company_holidays").select("calendar_event_id").not("calendar_event_id", "is", null),
    ]).then(([ev, linked]) => {
      if (!alive) return;
      const taken = new Set((linked.data || []).map((r) => r.calendar_event_id));
      setLegacy(((ev.data || []) as LegacyEvent[]).filter((e) => !taken.has(e.id)));
    });
    return () => { alive = false; };
  }, [canManage, version]);

  async function importLegacy() {
    setBusy(true);
    const payload = legacy.flatMap((ev) => {
      const { start, end } = legacySpan(ev);
      return datesBetween(start, end).slice(0, MAX_RANGE_DAYS).map((day) => ({ day, name: ev.title, description: ev.description, calendar_event_id: ev.id }));
    });
    const { error } = await createClient().from("company_holidays").upsert(payload, { onConflict: "org_id,day", ignoreDuplicates: true });
    setBusy(false);
    if (error) return toast.push(errorText(error), "danger");
    toast.push(`Added ${payload.length} date${payload.length === 1 ? "" : "s"} to the holiday list`, "success");
    refresh();
  }

  const upcoming = (rows || []).find((h) => h.day >= today);
  const months = React.useMemo(() => {
    const m = new Map<string, CompanyHoliday[]>();
    for (const h of rows || []) m.set(h.day.slice(0, 7), [...(m.get(h.day.slice(0, 7)) || []), h]);
    return [...m.entries()];
  }, [rows]);

  return (
    <div className="space-y-[var(--s3)] max-w-3xl">
      <Card>
        <CardHeader
          title={<span className="inline-flex items-center gap-2"><PartyPopper size={15} className="text-muted" /> Company holidays</span>}
          subtitle="On these days nobody is marked absent, no one is nudged to check in, and no leave is used."
          action={
            <span className="inline-flex items-center gap-1">
              <button className="btn btn-ghost btn-sm btn-icon" onClick={() => setYear((y) => y - 1)} aria-label="Previous year"><ChevronLeft size={15} /></button>
              <span className="num text-sm px-1">{year}</span>
              <button className="btn btn-ghost btn-sm btn-icon" onClick={() => setYear((y) => y + 1)} aria-label="Next year"><ChevronRight size={15} /></button>
            </span>
          }
        />
        <div className="px-[var(--s4)] pb-[var(--s4)] space-y-3">
          {upcoming && (
            <div className="rounded-[var(--radius-sm)] border border-[var(--holiday)] tone-holiday px-3 py-2 text-sm flex items-center gap-2 flex-wrap">
              <PartyPopper size={15} className="shrink-0" />
              <span><b>Next: {upcoming.name}</b> · {dayLabel(upcoming.day, { weekday: "long", day: "numeric", month: "long" })} · {untilLabel(upcoming.day, today).toLowerCase()}</span>
            </div>
          )}
          {canManage && (
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" size="sm" onClick={() => setDraft({ from: today.startsWith(String(year)) ? today : `${year}-01-01`, to: "", name: "", description: "" })}><CalendarPlus size={14} /> Add holiday</Button>
            </div>
          )}
          {!rows ? (
            <div className="space-y-2"><Skeleton className="h-10" /><Skeleton className="h-10" /><Skeleton className="h-10" /></div>
          ) : rows.length === 0 ? (
            <EmptyState icon={<PartyPopper size={18} />} title={`No company holidays in ${year}`} hint={canManage ? "Add the year's holidays so nobody is marked absent on them." : "HR has not published any holidays for this year yet."} />
          ) : (
            months.map(([ym, list]) => (
              <div key={ym}>
                <div className="eyebrow mb-1">{dayLabel(`${ym}-01`, { month: "long", year: "numeric" })}</div>
                <div className="divide-y border rounded-[var(--radius-sm)]">
                  {list.map((h) => (
                    <div key={h.id} className={cn("flex items-center gap-3 px-3 py-2", h.day < today && "opacity-60")}>
                      <div className="w-12 shrink-0 text-center">
                        <div className="text-lg num leading-none">{Number(h.day.slice(-2))}</div>
                        <div className="text-[10px] uppercase text-muted">{dayLabel(h.day, { weekday: "short" })}</div>
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium truncate">{h.name}</div>
                        {h.description && <div className="text-xs text-muted truncate">{h.description}</div>}
                      </div>
                      {isoWeekday(h.day) === 7 && <Pill tone="tone-muted" className="hidden sm:inline-flex" title="Sunday is already a week off">Sunday</Pill>}
                      <Pill tone={h.day === today ? "tone-holiday" : "tone-neutral"}>{untilLabel(h.day, today)}</Pill>
                      {canManage && (
                        <span className="inline-flex items-center">
                          <button className="btn btn-ghost btn-sm btn-icon" aria-label={`Edit ${h.name}`} onClick={() => setDraft({ id: h.id, from: h.day, to: "", name: h.name, description: h.description || "" })}><Pencil size={14} /></button>
                          <button className="btn btn-ghost btn-sm btn-icon" aria-label={`Remove ${h.name}`} onClick={() => setRemoving(h)}><Trash2 size={14} /></button>
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ))
          )}
          <div className="text-[11px] text-muted">When you apply for leave, holidays are skipped — they never use your balance. A holiday on a Sunday stays a week off.</div>
        </div>
      </Card>

      {canManage && legacy.length > 0 && (
        <Card>
          <CardHeader title="Found on the Calendar" subtitle={`${legacy.length} holiday${legacy.length === 1 ? " is" : "s are"} on the Calendar but not in this list, so attendance does not know about ${legacy.length === 1 ? "it" : "them"} yet.`} action={<Button size="sm" variant="primary" loading={busy} onClick={importLegacy}>Add to the list</Button>} />
          <div className="px-[var(--s4)] pb-[var(--s4)] text-sm divide-y border-t">
            {legacy.map((ev) => {
              const { start, end } = legacySpan(ev);
              return <div key={ev.id} className="py-1.5 flex items-center justify-between gap-2"><span className="truncate">{ev.title}</span><span className="text-xs text-muted num shrink-0">{start === end ? dayLabel(start, { day: "numeric", month: "short", year: "numeric" }) : `${dayLabel(start, { day: "numeric", month: "short" })} – ${dayLabel(end, { day: "numeric", month: "short", year: "numeric" })}`}</span></div>;
            })}
          </div>
        </Card>
      )}

      <Modal open={!!draft} onClose={() => setDraft(null)} title={draft?.id ? "Edit holiday" : "Add holiday"} width={520}>
        {draft && <HolidayForm key={draft.id || "new"} draft={draft} onClose={() => setDraft(null)} onSaved={() => { setDraft(null); refresh(); }} />}
      </Modal>
      <Modal open={!!removing} onClose={() => setRemoving(null)} title="Remove holiday" width={480}>
        {removing && <RemoveForm holiday={removing} onClose={() => setRemoving(null)} onRemoved={() => { setRemoving(null); refresh(); }} />}
      </Modal>
    </div>
  );
}

/* ------------------------------------------------------- impact preview */
function useImpact(days: string[]) {
  const key = days.join(",");
  const [state, setState] = React.useState<{ key: string; list: HolidayImpact[] } | null>(null);
  React.useEffect(() => {
    if (!days.length || days.length > MAX_RANGE_DAYS) return;
    let alive = true;
    const t = setTimeout(async () => {
      const supabase = createClient();
      const res = await Promise.all(days.map((day) => supabase.rpc("holiday_change_impact", { p_day: day })));
      if (!alive) return;
      setState({ key, list: res.map((r) => r.data as HolidayImpact | null).filter((x): x is HolidayImpact => !!x && !x.error) });
    }, 300);
    return () => { alive = false; clearTimeout(t); };
    // `days` is rebuilt every render; `key` is its value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return state && state.key === key ? summariseImpact(state.list) : null;
}

function ImpactNote({ impact, removing }: { impact: ReturnType<typeof summariseImpact> | null; removing?: boolean }) {
  if (!impact) return <div className="text-xs text-muted">Checking what this touches…</div>;
  return (
    <div className="rounded-[var(--radius-sm)] border sunken p-3 text-xs space-y-1">
      <div className="font-medium text-sm">What this touches</div>
      <div>{impact.people} people in the company{impact.days > 1 ? ` · ${impact.days} days` : ""}.</div>
      {impact.worked > 0 && <div>{impact.worked} clock-in{impact.worked === 1 ? "" : "s"} already recorded — {impact.worked === 1 ? "it is" : "they are"} kept exactly as recorded.</div>}
      {impact.reportedAbsent > 0 && <div>{impact.reportedAbsent} self-reported absence{impact.reportedAbsent === 1 ? "" : "s"} — kept as written, but never counted as unpaid.</div>}
      {impact.leaves > 0 && <div>{impact.leaves} leave request{impact.leaves === 1 ? "" : "s"} overlap{impact.leaves === 1 ? "s" : ""}. Their stored days are not recalculated; the people are told, and HR can adjust a balance if it is wrong.</div>}
      <div className="text-muted">{removing ? "Removing it makes the day an ordinary working day again: anyone with no clock-in will read as absent." : "Nothing is rewritten: attendance is read against this list, so you can move or remove a holiday later without damaging any record."}</div>
    </div>
  );
}

/* ------------------------------------------------------------ add / edit */
function HolidayForm({ draft, onClose, onSaved }: { draft: Draft; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [d, setD] = React.useState<Draft>(draft);
  const [busy, setBusy] = React.useState(false);
  const [ack, setAck] = React.useState(false);
  const editing = !!d.id;
  const to = editing ? d.from : d.to || d.from;
  const dates = datesBetween(d.from, to);
  const tooLong = dates.length > MAX_RANGE_DAYS;
  const watch = editing && draft.from !== d.from ? [d.from, draft.from] : dates;
  const impact = useImpact(tooLong ? [] : watch);
  const needsAck = !!impact?.past;
  const clash = !editing && !!impact && impact.alreadyHoliday > 0;
  const invalid = !d.name.trim() || !dates.length || tooLong;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (invalid) return toast.push(!d.name.trim() ? "Give the holiday a name" : tooLong ? `A holiday can span at most ${MAX_RANGE_DAYS} days at a time` : "Choose valid dates", "danger");
    setBusy(true);
    const supabase = createClient();
    const name = d.name.trim();
    const description = d.description.trim() || null;
    if (editing) {
      const { data, error } = await supabase.from("company_holidays").update({ day: d.from, name, description }).eq("id", d.id!).select("id");
      setBusy(false);
      if (error) return toast.push(errorText(error), "danger");
      if (!data?.length) return toast.push("You do not have permission to change holidays", "danger");
    } else {
      const { data, error } = await supabase.from("company_holidays").insert(dates.map((day) => ({ day, name, description }))).select("id");
      setBusy(false);
      if (error) return toast.push(errorText(error), "danger");
      if (!data?.length) return toast.push("You do not have permission to add holidays", "danger");
    }
    toast.push(editing ? "Holiday updated" : dates.length > 1 ? `${dates.length} holiday dates added` : "Holiday added", "success");
    onSaved();
  }

  return (
    <form onSubmit={save} className="space-y-3">
      <Field label="Name"><Input autoFocus value={d.name} onChange={(e) => setD((s) => ({ ...s, name: e.target.value }))} placeholder="e.g. Diwali" maxLength={120} required /></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label={editing ? "Date" : "From"}><Input type="date" value={d.from} onChange={(e) => setD((s) => ({ ...s, from: e.target.value, to: s.to && s.to < e.target.value ? "" : s.to }))} required /></Field>
        {!editing && <Field label="To (optional)" hint="For a holiday that lasts several days"><Input type="date" value={d.to} min={d.from} onChange={(e) => setD((s) => ({ ...s, to: e.target.value }))} /></Field>}
      </div>
      <Field label="Note (optional)"><Textarea rows={2} value={d.description} onChange={(e) => setD((s) => ({ ...s, description: e.target.value }))} maxLength={500} /></Field>
      {tooLong ? <div className="text-xs text-danger">That is more than {MAX_RANGE_DAYS} days. Add long closures in smaller parts.</div> : <ImpactNote impact={impact} />}
      {clash && <div className="text-xs text-danger">{impact!.alreadyHoliday} of these dates {impact!.alreadyHoliday === 1 ? "is" : "are"} already a holiday. Edit or remove {impact!.alreadyHoliday === 1 ? "it" : "them"} instead.</div>}
      {needsAck && (
        <label className="flex items-start gap-2 text-xs tone-warn rounded-[var(--radius-sm)] p-2">
          <input type="checkbox" className="mt-0.5" checked={ack} onChange={(e) => setAck(e.target.checked)} />
          <span>This includes a date that has already passed. Anyone without a clock-in that day will stop reading as absent, in every report and in the pay summary. I understand.</span>
        </label>
      )}
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="primary" loading={busy} disabled={invalid || clash || (needsAck && !ack)}>{editing ? "Save" : dates.length > 1 ? `Add ${dates.length} days` : "Add holiday"}</Button>
      </div>
    </form>
  );
}

/* ---------------------------------------------------------------- remove */
function RemoveForm({ holiday, onClose, onRemoved }: { holiday: CompanyHoliday; onClose: () => void; onRemoved: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = React.useState(false);
  const [ack, setAck] = React.useState(false);
  const impact = useImpact([holiday.day]);
  const needsAck = !!impact?.past;

  async function remove() {
    setBusy(true);
    const { data, error } = await createClient().from("company_holidays").delete().eq("id", holiday.id).select("id");
    setBusy(false);
    if (error) return toast.push(error.message, "danger");
    if (!data?.length) return toast.push("You do not have permission to remove holidays", "danger");
    toast.push("Holiday removed", "success");
    onRemoved();
  }

  return (
    <div className="space-y-3">
      <div className="text-sm"><b>{holiday.name}</b> · {dayLabel(holiday.day, { weekday: "long", day: "numeric", month: "long", year: "numeric" })}</div>
      <ImpactNote impact={impact} removing />
      {needsAck && (
        <label className="flex items-start gap-2 text-xs tone-warn rounded-[var(--radius-sm)] p-2">
          <input type="checkbox" className="mt-0.5" checked={ack} onChange={(e) => setAck(e.target.checked)} />
          <span>This date has already passed. Removing it makes everyone without a clock-in that day read as absent again, in every report and in the pay summary. I understand.</span>
        </label>
      )}
      <div className="flex items-center justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>Keep it</Button>
        <Button variant="danger" loading={busy} disabled={needsAck && !ack} onClick={remove}>Remove holiday</Button>
      </div>
    </div>
  );
}

/* ----------------------------------------------- upcoming (for My attendance) */
export function UpcomingHolidays() {
  const today = istDay();
  const [rows, setRows] = React.useState<CompanyHoliday[] | null>(null);
  const [tick, setTick] = React.useState(0);
  React.useEffect(() => onData(["company_holidays"], () => setTick((v) => v + 1)), []);
  React.useEffect(() => {
    let alive = true;
    createClient().from("company_holidays").select("id,day,name,description").gte("day", today).order("day").limit(3)
      .then(({ data }) => { if (alive) setRows((data || []) as CompanyHoliday[]); });
    return () => { alive = false; };
  }, [today, tick]);
  if (rows && rows.length === 0) return null;
  return (
    <Card className="min-w-0">
      <CardHeader title={<span className="inline-flex items-center gap-2"><PartyPopper size={15} className="text-muted" /> Upcoming holidays</span>} subtitle="The company is closed — nobody is marked absent" action={<Link href="/leave?tab=holidays" className="btn btn-ghost btn-sm">All</Link>} />
      <div className="px-[var(--s4)] pb-[var(--s4)] space-y-1.5">
        {!rows ? <Skeleton className="h-8" /> : rows.map((h) => (
          <div key={h.id} className="flex items-center justify-between gap-2 text-sm">
            <span className="truncate">{h.name}</span>
            <span className="text-xs text-muted num shrink-0">{dayLabel(h.day, { weekday: "short", day: "numeric", month: "short" })} · {untilLabel(h.day, today).toLowerCase()}</span>
          </div>
        ))}
      </div>
    </Card>
  );
}
