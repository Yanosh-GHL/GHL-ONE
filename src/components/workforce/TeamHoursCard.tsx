"use client";

import * as React from "react";
import { createClient } from "@/lib/supabase/client";
import { Button, Card, CardHeader, Input, useToast } from "@/components/ui";

type Rule = { hours: string; default_start: string; earliest: string; latest: string };
type Team = { id: string; name: string; rule: Rule };

function ruleOf(settings: unknown): Rule {
  const s = ((settings as { schedule?: Record<string, unknown> } | null)?.schedule || {}) as { minutes?: number; default_start?: string; earliest?: string; latest?: string };
  return { hours: String((s.minutes ?? 540) / 60), default_start: s.default_start || "10:00", earliest: s.earliest || "08:00", latest: s.latest || "11:00" };
}

/** Each team's working day length and allowed start times (0109). Shown to HR and administrators. */
export function TeamHoursCard() {
  const toast = useToast();
  const [teams, setTeams] = React.useState<Team[] | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);

  React.useEffect(() => {
    let alive = true;
    const db = createClient();
    (async () => {
      const { data: allowed } = await db.rpc("can_manage_schedules");
      if (!allowed) return;
      const { data } = await db.from("departments").select("id,name,settings").order("name");
      if (alive) setTeams((data || []).map((d) => ({ id: d.id, name: d.name, rule: ruleOf(d.settings) })));
    })();
    return () => { alive = false; };
  }, []);

  if (!teams) return null;

  const edit = (id: string, patch: Partial<Rule>) => setTeams((list) => list!.map((t) => (t.id === id ? { ...t, rule: { ...t.rule, ...patch } } : t)));

  async function save(t: Team) {
    setBusy(t.id);
    try {
      const { error } = await createClient().rpc("set_department_schedule", { p_department: t.id, p_hours: Number(t.rule.hours), p_earliest: t.rule.earliest, p_latest: t.rule.latest, p_default: t.rule.default_start });
      if (error) return toast.push(error.message, "danger");
      toast.push(`${t.name} hours saved`, "success");
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card>
      <CardHeader title="Team working hours" subtitle="The end time follows from the start and the hours per day. Applies to future changes; nobody's current hours move." />
      <div className="px-[var(--s4)] pb-[var(--s4)] overflow-x-auto">
        <table className="w-full min-w-[560px] text-sm">
          <thead><tr className="text-left text-xs text-muted"><th className="py-1">Team</th><th>Hours per day</th><th>Default start</th><th>Earliest</th><th>Latest</th><th /></tr></thead>
          <tbody>
            {teams.map((t) => (
              <tr key={t.id}>
                <td className="py-1 pr-2">{t.name}</td>
                <td className="pr-2"><Input type="number" min={4} max={12} step={0.5} value={t.rule.hours} aria-label={`${t.name} hours per day`} onChange={(e) => edit(t.id, { hours: e.target.value })} /></td>
                <td className="pr-2"><Input type="time" step={1800} value={t.rule.default_start} aria-label={`${t.name} default start`} onChange={(e) => edit(t.id, { default_start: e.target.value })} /></td>
                <td className="pr-2"><Input type="time" step={1800} value={t.rule.earliest} aria-label={`${t.name} earliest start`} onChange={(e) => edit(t.id, { earliest: e.target.value })} /></td>
                <td className="pr-2"><Input type="time" step={1800} value={t.rule.latest} aria-label={`${t.name} latest start`} onChange={(e) => edit(t.id, { latest: e.target.value })} /></td>
                <td className="text-right"><Button type="button" size="xs" loading={busy === t.id} onClick={() => save(t)}>Save</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
