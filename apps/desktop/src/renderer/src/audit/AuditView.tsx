import * as React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { AuditEvent } from "@conflux/ipc";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "../components/ui/tabs";
import { toast } from "../components/ui/toaster";
import { AuditLogPanel } from "./AuditLogPanel";
import { EnterpriseAuditView, type EnterpriseAuditEntry } from "../enterprise/EnterpriseAuditView";

/** Map a workspace audit event onto the organisation-level audit entry shape. */
function toEnterpriseEntry(event: AuditEvent): EnterpriseAuditEntry {
  const severity: EnterpriseAuditEntry["severity"] =
    event.status === "failure"
      ? "error"
      : event.status === "denied"
        ? "security"
        : event.category === "secret" || event.category === "auth" || event.category === "policy"
          ? "warn"
          : "info";
  return {
    id: event.eventId,
    timestamp: event.timestamp,
    action: event.action,
    actor: event.actor.name ?? `${event.actor.type}:${event.actor.id}`,
    category: event.category,
    severity,
    details: {
      status: event.status,
      ...(event.resourceType ? { resourceType: event.resourceType } : {}),
      ...(event.resourceId ? { resourceId: event.resourceId } : {}),
      hash: event.hash,
      ...event.metadata,
    },
  };
}

function download(filename: string, mime: string, data: string): void {
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Audit side-bar view: the tamper-evident workspace trail (Workspace) and the
 * organisation-level governance view (Organization, TASK-ENT-006). Both read the
 * same real `audit:listEvents` stream — nothing here is sample data.
 */
export function AuditView({ workspaceId }: { workspaceId: string }): JSX.Element {
  const [tab, setTab] = useState<"workspace" | "organization">("workspace");
  const [events, setEvents] = useState<AuditEvent[]>([]);

  const load = useCallback(async () => {
    const result = await window.conflux.audit.listEvents({ workspaceId, limit: 500, offset: 0 });
    if (result.ok) setEvents(result.data.events);
    else toast.error("Could not load audit events", { description: result.error.message });
  }, [workspaceId]);

  useEffect(() => {
    if (tab === "organization") void load();
  }, [tab, load]);

  const entries = useMemo(() => events.map(toEnterpriseEntry), [events]);

  const onExport = useCallback(
    (format: "json" | "csv") => {
      if (format === "json") {
        download(`conflux-org-audit-${Date.now()}.json`, "application/json", JSON.stringify(entries, null, 2));
        return;
      }
      const header = "id,timestamp,action,actor,category,severity";
      const rows = entries.map((e) =>
        [e.id, new Date(e.timestamp).toISOString(), e.action, e.actor, e.category, e.severity]
          .map((v) => `"${String(v).replace(/"/g, '""')}"`)
          .join(","),
      );
      download(`conflux-org-audit-${Date.now()}.csv`, "text/csv", [header, ...rows].join("\n"));
    },
    [entries],
  );

  return (
    <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)} className="flex h-full min-h-0 flex-col">
      <div className="flex h-8 shrink-0 items-stretch border-b border-border-subtle px-2">
        <TabsList aria-label="Audit scope">
          <TabsTrigger value="workspace" data-testid="audit-scope-workspace">
            Workspace
          </TabsTrigger>
          <TabsTrigger value="organization" data-testid="audit-scope-organization">
            Organization
          </TabsTrigger>
        </TabsList>
      </div>
      <TabsContent value="workspace" className="min-h-0 flex-1 overflow-auto">
        <AuditLogPanel workspaceId={workspaceId} />
      </TabsContent>
      <TabsContent value="organization" className="min-h-0 flex-1 overflow-auto">
        <EnterpriseAuditView entries={entries} onRefresh={() => void load()} onExport={onExport} />
      </TabsContent>
    </Tabs>
  );
}
