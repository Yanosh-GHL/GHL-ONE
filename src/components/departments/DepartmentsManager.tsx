"use client";

import * as React from "react";
import { Building2, Pencil, Plus } from "lucide-react";
import { Button, EmptyState, PageHeader } from "@/components/ui";
import { DepartmentModal } from "@/components/admin/DepartmentsAdmin";
import { DepartmentCard, type DepartmentHealth } from "@/components/departments/DepartmentCard";
import type { Tables } from "@/lib/utils";

type Dept = Tables<"departments">;

/**
 * Company → Departments. Everyone sees the health cards; a company Super Admin also gets
 * New department and an Edit button on each card (the same editor as Admin → Departments).
 * The buttons are a courtesy: dept_write decides in Postgres, and deleting a department that still
 * has people, chats or open work is refused there with the reason (0094).
 */
export function DepartmentsManager({ rows, departments, canManage, subtitle }: { rows: DepartmentHealth[]; departments: Dept[]; canManage: boolean; subtitle: string }) {
  const [editing, setEditing] = React.useState<Dept | "new" | null>(null);
  const byId = React.useMemo(() => new Map(departments.map((d) => [d.id, d])), [departments]);
  const nextPosition = departments.reduce((m, d) => Math.max(m, d.position + 1), 0);

  return (
    <div className="page">
      <PageHeader
        eyebrow="Company"
        title="Departments"
        subtitle={subtitle}
        actions={canManage ? <Button variant="primary" onClick={() => setEditing("new")}><Plus size={15} /> New department</Button> : undefined}
      />
      {rows.length === 0 ? (
        <div className="card">
          <EmptyState icon={<Building2 size={18} />} title="No departments" hint={canManage ? "Create the first one with New department." : "Departments are set up by a company Super Admin."} />
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 stagger">
          {rows.map((r) => {
            const d = byId.get(r.department_id);
            return (
              <div key={r.department_id} className="relative min-w-0 flex">
                <DepartmentCard d={r} reserveCorner={canManage && !!d} />
                {canManage && d && (
                  <Button size="sm" variant="ghost" icon onClick={() => setEditing(d)} className="!absolute bottom-3 right-3" aria-label={`Edit ${r.name}`} title={`Edit or delete ${r.name}`}>
                    <Pencil size={14} />
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      )}
      {canManage && <DepartmentModal dept={editing} onClose={() => setEditing(null)} nextPosition={nextPosition} />}
    </div>
  );
}
