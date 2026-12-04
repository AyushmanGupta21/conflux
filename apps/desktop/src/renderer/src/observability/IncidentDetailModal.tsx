import React, { useState } from "react";
import {
  Bot,
  Check,
  CircleCheck,
  Copy,
  ExternalLink,
  Eye,
  Flame,
  Info,
  Lightbulb,
  Plus,
  Siren,
  TriangleAlert,
  X,
  Zap,
} from "lucide-react";
import type { IncidentStatus, IncidentSeverity, ObservabilityProviderType } from "@conflux/ipc";
import { Badge, type BadgeProps } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Tooltip } from "../components/ui/tooltip";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { useObservabilityStore } from "./observabilityStore";
import { sentenceCase } from "../lib/format";

type Tone = NonNullable<BadgeProps["tone"]>;

const PROVIDER_NAME: Record<ObservabilityProviderType, string> = { sentry: "Sentry", datadog: "Datadog", grafana: "Grafana", pagerduty: "PagerDuty" };

const SEVERITY_THEMES: Record<IncidentSeverity, { tone: Tone; icon: React.ElementType }> = {
  critical: { tone: "danger", icon: Siren },
  high: { tone: "danger", icon: TriangleAlert },
  medium: { tone: "warn", icon: Zap },
  low: { tone: "info", icon: Info },
  info: { tone: "neutral", icon: Lightbulb },
};

const STATUS_THEMES: Record<IncidentStatus, { tone: Tone; icon: React.ElementType }> = {
  triggered: { tone: "danger", icon: Flame },
  acknowledged: { tone: "warn", icon: Eye },
  resolved: { tone: "success", icon: Check },
};

interface IncidentDetailModalProps {
  workspaceId: string;
}

/**
 * Incident inspector (Section 53, TASK-OBS-003..005): provider/severity/status, parsed
 * stack trace, tags, and the "import as task + feed to agent" triage action.
 */
export function IncidentDetailModal({ workspaceId }: IncidentDetailModalProps): JSX.Element | null {
  const {
    selectedIncident: incident,
    isDetailModalOpen,
    setDetailModalOpen,
    updateIncidentStatus,
    importIncidentToTask,
  } = useObservabilityStore();

  const [copied, setCopied] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [taskTitleOverride, setTaskTitleOverride] = useState("");

  if (!isDetailModalOpen || !incident) return null;

  const sevTheme = SEVERITY_THEMES[incident.severity] || SEVERITY_THEMES.medium;
  const statusTheme = STATUS_THEMES[incident.status] || STATUS_THEMES.triggered;
  const SeverityIcon = sevTheme.icon;
  const StatusIcon = statusTheme.icon;
  const tagEntries = incident.tags ? Object.entries(incident.tags) : [];

  const handleCopyStackTrace = () => {
    if (incident.stackTrace) {
      void navigator.clipboard.writeText(incident.stackTrace);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleStatusChange = async (newStatus: IncidentStatus) => {
    await updateIncidentStatus(workspaceId, incident.incidentId, newStatus);
  };

  const handleImportToTask = async () => {
    setIsImporting(true);
    await importIncidentToTask(
      workspaceId,
      incident.incidentId,
      taskTitleOverride.trim() || undefined,
    );
    setIsImporting(false);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) setDetailModalOpen(false);
      }}
    >
      <DialogContent size="lg" hideClose data-testid="incident-detail-modal" aria-describedby="incident-detail-desc">
        <DialogHeader className="pr-10">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone="outline">{PROVIDER_NAME[incident.provider] ?? incident.provider}</Badge>
            <Badge tone={sevTheme.tone} data-testid="modal-severity-badge">
              <SeverityIcon aria-hidden="true" />
              <span>{sentenceCase(incident.severity)}</span>
            </Badge>
            <Badge tone={statusTheme.tone} data-testid="modal-status-badge">
              <StatusIcon aria-hidden="true" />
              <span>{sentenceCase(incident.status)}</span>
            </Badge>
            <span className="font-mono text-2xs text-fg-subtle">ID: {incident.externalId}</span>
          </div>
          <DialogTitle data-testid="modal-incident-title" className="break-words">
            {incident.title}
          </DialogTitle>
          <DialogDescription id="incident-detail-desc" className="sr-only-a11y">
            Incident details, stack trace, and triage actions.
          </DialogDescription>
          <Tooltip content="Close">
            <Button
              variant="ghost"
              size="icon-sm"
              className="absolute right-2 top-2"
              data-testid="btn-close-incident-modal"
              aria-label="Close"
              onClick={() => setDetailModalOpen(false)}
            >
              <X />
            </Button>
          </Tooltip>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-4">
          {/* Metadata Row */}
          <dl className="flex flex-wrap gap-x-5 gap-y-1 rounded-md border border-border-subtle bg-surface-sunken px-3 py-2 text-xs">
            <div>
              <dt className="inline text-fg-subtle">Service: </dt>
              <dd className="inline font-medium text-fg">{incident.serviceName || "unknown"}</dd>
            </div>
            <div>
              <dt className="inline text-fg-subtle">Environment: </dt>
              <dd className="inline font-medium text-fg">{incident.environment || "production"}</dd>
            </div>
            <div>
              <dt className="inline text-fg-subtle">Events: </dt>
              <dd className="inline font-medium text-fg tabular-nums">{incident.eventCount ?? 1}</dd>
            </div>
            <div>
              <dt className="inline text-fg-subtle">Last Seen: </dt>
              <dd className="inline font-medium text-fg tabular-nums">{new Date(incident.lastSeenAt).toLocaleString()}</dd>
            </div>
          </dl>

          {/* Summary */}
          <section className="flex flex-col gap-1">
            <span className="text-heading">Summary</span>
            <p className="m-0 text-md leading-relaxed text-fg">{incident.summary}</p>
          </section>

          {/* Stack Trace / Error Diagnostics */}
          {incident.stackTrace && (
            <section className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-heading">Stack Trace &amp; Diagnostics</span>
                <Button
                  variant="ghost"
                  size="xs"
                  data-testid="btn-copy-stack-trace"
                  onClick={handleCopyStackTrace}
                  className={copied ? "text-success" : undefined}
                >
                  {copied ? <Check /> : <Copy />}
                  {copied ? "Copied" : "Copy Stack Trace"}
                </Button>
              </div>
              <pre
                data-testid="incident-stack-trace"
                className="m-0 max-h-[220px] overflow-x-auto whitespace-pre-wrap rounded-md border border-border-subtle bg-surface-sunken p-3 font-mono text-xs leading-snug text-danger"
              >
                {incident.stackTrace}
              </pre>
            </section>
          )}

          {/* Tags */}
          {tagEntries.length > 0 && (
            <section className="flex flex-col gap-1.5">
              <span className="text-heading">Tags ({tagEntries.length})</span>
              <div className="flex flex-wrap gap-1.5">
                {tagEntries.map(([k, v]) => (
                  <Badge key={k} tone="outline" className="normal-case tracking-normal">
                    <span className="font-semibold text-fg">{k}</span>: {v}
                  </Badge>
                ))}
              </div>
            </section>
          )}

          {/* Agent Triage / Task Generation (TASK-OBS-005) */}
          <section className="flex flex-col gap-2 rounded-md border border-border-subtle bg-surface-raised p-3">
            <div className="flex items-center gap-2">
              <Bot className="size-4 text-agent" aria-hidden="true" />
              <strong className="text-md font-semibold text-fg">Agent triage &amp; task generation</strong>
            </div>
            <p className="m-0 text-xs text-fg-muted">
              Converts this incident into a Conflux task with sanitized stack traces and creates a pattern memory in Project Brain for active pair-programming agents.
            </p>

            {incident.importedTaskId ? (
              <div
                role="status"
                className="flex items-center gap-1.5 rounded-md border border-success/40 bg-success-bg px-3 py-2 text-xs text-success animate-fade-in"
                data-testid="incident-imported-badge"
              >
                ✓ Imported as Task: <strong className="font-mono">{incident.importedTaskId}</strong>
              </div>
            ) : (
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  type="text"
                  size="sm"
                  placeholder="Task title (optional override)..."
                  aria-label="Task title override"
                  value={taskTitleOverride}
                  disabled={isImporting}
                  onChange={(e) => setTaskTitleOverride(e.target.value)}
                  className="flex-1"
                />
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="btn-import-to-task"
                  disabled={isImporting}
                  loading={isImporting}
                  onClick={handleImportToTask}
                  className="shrink-0"
                >
                  {isImporting ? null : <Plus />}
                  {isImporting ? "Importing…" : "Import as Task & Feed to Agent"}
                </Button>
              </div>
            )}
          </section>
        </DialogBody>

        <DialogFooter className="justify-between">
          <div className="min-w-0">
            {incident.externalUrl && (
              <Button variant="link" size="xs" asChild>
                <a href={incident.externalUrl} target="_blank" rel="noreferrer">
                  Open in {PROVIDER_NAME[incident.provider] ?? incident.provider}
                  <ExternalLink aria-hidden="true" />
                </a>
              </Button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {incident.status !== "acknowledged" && incident.status !== "resolved" && (
              <Button variant="secondary" size="sm" data-testid="btn-ack-incident" onClick={() => void handleStatusChange("acknowledged")}>
                <Eye /> Acknowledge
              </Button>
            )}

            {incident.status !== "resolved" && (
              <Button variant="success" size="sm" data-testid="btn-resolve-incident" onClick={() => void handleStatusChange("resolved")}>
                <CircleCheck /> Resolve
              </Button>
            )}

            <Button variant="ghost" size="sm" onClick={() => setDetailModalOpen(false)}>
              Close
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
