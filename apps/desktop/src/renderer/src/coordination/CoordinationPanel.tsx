import * as React from "react";
import { useCallback, useEffect, useState } from "react";
import {
  Target,
  Handshake,
  Network,
  Swords,
  FileText,
  Braces,
  ArrowRight,
  MapPin,
  Lightbulb,
  Bot,
  ChevronRight,
  Check,
  TriangleAlert,
} from "lucide-react";
import type { AgentIntent, AgentClaim, TaskDependency, SemanticConflict } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { EmptyState } from "../components/ui/empty-state";
import { SkeletonRows } from "../components/ui/skeleton";
import { toast } from "../components/ui/toaster";
import { sentenceCase } from "../lib/format";

// ---------------------------------------------------------------------------
// Types (mirrored from @conflux/ipc for renderer use)
// ---------------------------------------------------------------------------

interface CoordinationPanelProps {
  workspaceId: string;
}

// ---------------------------------------------------------------------------
// Small reusable subcomponents
// ---------------------------------------------------------------------------

function SectionHeader({ icon: Icon, title, count }: { icon: React.ElementType; title: string; count: number }) {
  return (
    <div className="flex h-7 shrink-0 items-center gap-1.5 px-3">
      <Icon className="size-3 text-fg-subtle" aria-hidden="true" />
      <span className="text-label">{title}</span>
      {count > 0 && (
        <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-pill bg-surface-sunken px-1.5 text-2xs font-semibold tabular-nums text-fg-muted">
          {count}
        </span>
      )}
    </div>
  );
}

function SectionError({ message }: { message: string }) {
  return (
    <p role="alert" className="mx-3 mb-2 flex items-start gap-1.5 rounded-md border border-danger/40 bg-danger-bg px-2 py-1.5 text-xs text-danger">
      <TriangleAlert className="mt-px size-3 shrink-0" aria-hidden="true" />
      <span>{message}</span>
    </p>
  );
}

/** Lifecycle dot: live for in-flight, neutral for settled, danger for broken, warn otherwise. */
function StateDot({ status, className }: { status: string; className?: string }) {
  const tone =
    status === "active" || status === "running" || status === "pending"
      ? "bg-live"
      : status === "completed" || status === "satisfied"
        ? "bg-neutral"
        : status === "expired" || status === "broken" || status === "blocked"
          ? "bg-danger"
          : "bg-warn";
  return <span role="img" aria-label={status} className={cn("inline-block size-1.5 shrink-0 rounded-pill", tone, className)} />;
}

const PRIORITY_TONE: Record<string, "danger" | "neutral" | "outline"> = {
  high: "danger",
  low: "neutral",
};

// ---------------------------------------------------------------------------
// Intents section — TASK-INTENT-005
// ---------------------------------------------------------------------------

function IntentsSection({ workspaceId }: { workspaceId: string }) {
  const [intents, setIntents] = useState<AgentIntent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    const result = await window.conflux.intent.list({ workspaceId });
    setLoading(false);
    if (result.ok) {
      setIntents(result.data.intents);
      setError(null);
    } else {
      setError(result.error.message);
    }
  }, [workspaceId]);

  useEffect(() => {
    void refresh();
    // Refresh on any agent event (intents update when scope expands).
    const unsub = window.conflux.events.onAgentEvent(() => void refresh());
    return unsub;
  }, [refresh]);

  const active = intents.filter((i) => i.status === "active");
  const recent = intents.filter((i) => i.status !== "active").slice(0, 5);

  return (
    <section aria-label="Agent Intents" className="border-b border-border-subtle pb-2">
      <SectionHeader icon={Target} title="Agent Intents" count={active.length} />
      {error ? <SectionError message={error} /> : null}
      {loading && intents.length === 0 && <SkeletonRows rows={2} className="px-3 py-0" />}
      {!loading && active.length === 0 && (
        <EmptyState compact icon={<Target />} title="No active intents" description="Start an agent run to see its declared goal." />
      )}
      {active.length > 0 && (
        <ul className="flex flex-col gap-1 px-2" aria-label="Active intents">
          {active.map((intent) => (
            <li
              key={intent.intentId}
              id={`intent-${intent.intentId}`}
              className="rounded-md border border-border-subtle bg-surface-base/40 px-2 py-1.5 text-sm transition-ui hover:border-border"
            >
              <div className="flex items-center gap-2">
                <StateDot status={intent.status} />
                <span className="min-w-0 flex-1 truncate font-medium text-fg" title={intent.goal}>
                  {intent.goal}
                </span>
                <Badge tone={PRIORITY_TONE[intent.priority] ?? "outline"}>{sentenceCase(intent.priority)}</Badge>
              </div>
              {intent.scope.files.length > 0 && (
                <div className="mt-1 truncate text-2xs text-fg-subtle">
                  <span className="text-fg-muted">Files: </span>
                  <span className="font-mono">{intent.scope.files.slice(0, 3).join(", ")}</span>
                  {intent.scope.files.length > 3 && ` +${intent.scope.files.length - 3} more`}
                </div>
              )}
              {intent.scope.symbols.length > 0 && (
                <div className="mt-0.5 truncate text-2xs text-fg-subtle">
                  <span className="text-fg-muted">Symbols: </span>
                  <span className="font-mono">{intent.scope.symbols.slice(0, 3).join(", ")}</span>
                  {intent.scope.symbols.length > 3 && ` +${intent.scope.symbols.length - 3} more`}
                </div>
              )}
              {intent.expectedOutputs.length > 0 && (
                <div className="mt-0.5 truncate text-2xs text-fg-subtle">
                  <span className="text-fg-muted">Expected: </span>
                  {intent.expectedOutputs.join(", ")}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {recent.length > 0 && (
        <details className="group mx-2 mt-1 text-xs">
          <summary className="flex cursor-pointer select-none list-none items-center gap-1 rounded-sm px-1 py-1 text-fg-subtle transition-ui hover:bg-surface-hover hover:text-fg">
            <ChevronRight className="size-3 transition-transform duration-[var(--duration-micro)] group-open:rotate-90" aria-hidden="true" />
            Recent intents ({recent.length})
          </summary>
          <ul className="mt-0.5 flex flex-col">
            {recent.map((intent) => (
              <li key={intent.intentId} className="flex items-center gap-2 rounded-sm px-2 py-1 text-fg-subtle transition-ui hover:bg-surface-hover">
                <StateDot status={intent.status} />
                <span className="min-w-0 flex-1 truncate" title={intent.goal}>
                  {intent.goal}
                </span>
                <span className="text-2xs">{intent.status}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Claims section — TASK-OWNERSHIP-006
// ---------------------------------------------------------------------------

function ClaimsSection({ workspaceId }: { workspaceId: string }) {
  const [claims, setClaims] = useState<AgentClaim[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    const result = await window.conflux.claim.list({ workspaceId });
    setLoading(false);
    if (result.ok) {
      setClaims(result.data.claims);
      setError(null);
    } else {
      setError(result.error.message);
    }
  }, [workspaceId]);

  useEffect(() => {
    void refresh();
    const unsub = window.conflux.events.onAgentEvent(() => void refresh());
    return unsub;
  }, [refresh]);

  const active = claims.filter((c) => c.status === "active");
  // Group by agentRunId to keep the list readable.
  const byRun = active.reduce<Record<string, AgentClaim[]>>((acc, c) => {
    (acc[c.agentRunId] ??= []).push(c);
    return acc;
  }, {});

  return (
    <section aria-label="Ownership Claims" className="border-b border-border-subtle pb-2">
      <SectionHeader icon={Handshake} title="Ownership Claims" count={active.length} />
      {error ? <SectionError message={error} /> : null}
      {loading && claims.length === 0 && <SkeletonRows rows={2} className="px-3 py-0" />}
      {!loading && active.length === 0 && (
        <EmptyState compact icon={<Handshake />} title="No active claims" description="Agents claim files/symbols when they write them." />
      )}
      {Object.keys(byRun).length > 0 && (
        <ul className="flex flex-col gap-1 px-2" aria-label="Claims by run">
          {Object.entries(byRun).map(([runId, runClaims]) => {
            const fileClaims = runClaims.filter((c) => c.resourceType === "file");
            const symbolClaims = runClaims.filter((c) => c.resourceType === "symbol");
            return (
              <li
                key={runId}
                className="rounded-md border border-border-subtle bg-surface-base/40 px-2 py-1.5 text-sm transition-ui hover:border-border"
              >
                <div className="flex items-center gap-1.5 text-xs font-medium text-fg-muted">
                  <Bot className="size-3 text-agent" aria-hidden="true" />
                  Run: <code className="font-mono text-2xs text-fg">{runId.slice(-12)}</code>
                </div>
                {fileClaims.length > 0 && (
                  <div className="mt-1 flex items-start gap-1.5 text-2xs text-fg-subtle">
                    <FileText className="mt-px size-3 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 truncate">
                      Files ({fileClaims.length}):{" "}
                      <span className="font-mono">
                        {fileClaims
                          .slice(0, 3)
                          .map((c) => c.resourceKey)
                          .join(", ")}
                      </span>
                      {fileClaims.length > 3 && ` +${fileClaims.length - 3} more`}
                    </span>
                  </div>
                )}
                {symbolClaims.length > 0 && (
                  <div className="mt-0.5 flex items-start gap-1.5 text-2xs text-fg-subtle">
                    <Braces className="mt-px size-3 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 truncate">
                      Symbols ({symbolClaims.length}):{" "}
                      <span className="font-mono">
                        {symbolClaims
                          .slice(0, 3)
                          .map((c) => c.resourceKey.split("#")[1] ?? c.resourceKey)
                          .join(", ")}
                      </span>
                      {symbolClaims.length > 3 && ` +${symbolClaims.length - 3} more`}
                    </span>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Dependency graph — TASK-DEPENDENCY-007
// Renders as a simple list-with-impact-traversal (no external library needed).
// ---------------------------------------------------------------------------

function DependencyGraph({ workspaceId }: { workspaceId: string }) {
  const [deps, setDeps] = useState<TaskDependency[]>([]);
  const [impacted, setImpacted] = useState<TaskDependency[]>([]);
  const [selectedSource, setSelectedSource] = useState<{ type: string; id: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    const result = await window.conflux.dependency.list({ workspaceId });
    setLoading(false);
    if (result.ok) {
      setDeps(result.data.dependencies);
      setError(null);
    } else {
      setError(result.error.message);
    }
  }, [workspaceId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleSelectSource = useCallback(
    async (dep: TaskDependency) => {
      const key = `${dep.sourceType}:${dep.sourceId}`;
      if (selectedSource && `${selectedSource.type}:${selectedSource.id}` === key) {
        setSelectedSource(null);
        setImpacted([]);
        return;
      }
      setSelectedSource({ type: dep.sourceType, id: dep.sourceId });
      const result = await window.conflux.dependency.traverseImpact({
        workspaceId,
        sourceType: dep.sourceType,
        sourceId: dep.sourceId,
      });
      if (result.ok) setImpacted(result.data.impacted);
      else setError(result.error.message);
    },
    [workspaceId, selectedSource],
  );

  const statusTone = (status: string) =>
    status === "satisfied" ? "bg-success" : status === "blocked" || status === "broken" ? "bg-danger" : "bg-warn";

  return (
    <section id="dependency-graph" aria-label="Dependencies" className="border-b border-border-subtle pb-2">
      <SectionHeader icon={Network} title="Dependencies" count={deps.length} />
      {error ? <SectionError message={error} /> : null}
      {loading && deps.length === 0 && <SkeletonRows rows={3} className="px-3 py-0" />}
      {!loading && deps.length === 0 && (
        <EmptyState
          compact
          icon={<Network />}
          title="No dependency edges"
          description="When one task, agent or file depends on another, the link appears here."
        />
      )}
      {deps.length > 0 && (
        <ul className="flex flex-col gap-0.5 px-2" aria-label="Dependency edges">
          {deps.map((dep) => {
            const isSelected = selectedSource?.type === dep.sourceType && selectedSource.id === dep.sourceId;
            const isImpacted = impacted.some((i) => i.dependencyId === dep.dependencyId);
            return (
              <li key={dep.dependencyId}>
                <button
                  type="button"
                  id={`dep-${dep.dependencyId}`}
                  aria-pressed={isSelected}
                  onClick={() => void handleSelectSource(dep)}
                  className={cn(
                    "flex h-7 w-full items-center gap-1.5 rounded-md border px-2 text-left text-xs transition-ui outline-none focus-visible:shadow-[var(--focus-ring)]",
                    isSelected
                      ? "border-border-strong bg-surface-selected text-fg"
                      : isImpacted
                        ? "border-info/40 bg-info-bg text-fg"
                        : "border-transparent text-fg-muted hover:bg-surface-hover hover:text-fg",
                  )}
                >
                  <span role="img" aria-label={dep.status} className={cn("inline-block size-1.5 shrink-0 rounded-pill", statusTone(dep.status))} />
                  <span className="shrink-0 text-fg-subtle">{dep.sourceType}</span>
                  <span className="min-w-0 flex-1 truncate font-mono" title={dep.sourceId}>
                    {dep.sourceId.length > 18 ? `…${dep.sourceId.slice(-16)}` : dep.sourceId}
                  </span>
                  <ArrowRight className="size-3 shrink-0 text-fg-subtle" aria-label="depends on" />
                  <span className="shrink-0 text-fg-subtle">{dep.targetType}</span>
                  <span className="min-w-0 truncate font-mono" title={dep.targetId}>
                    {dep.targetId.length > 18 ? `…${dep.targetId.slice(-16)}` : dep.targetId}
                  </span>
                  <Badge tone="outline" size="sm" className="shrink-0">
                    {sentenceCase(dep.severity)}
                  </Badge>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {selectedSource && impacted.length > 0 && (
        <div className="mx-2 mt-1.5 animate-fade-in rounded-md border border-info/40 bg-info-bg px-2 py-1.5 text-xs text-fg-muted">
          <strong className="font-semibold text-info">Impact of {selectedSource.id.slice(-12)}:</strong>
          <ul className="mt-1 flex flex-col gap-0.5">
            {impacted.map((i) => (
              <li key={i.dependencyId} className="flex items-center gap-1.5">
                <ArrowRight className="size-3 shrink-0 text-info" aria-hidden="true" />
                <span className="shrink-0">{i.targetType}</span>
                <code className="min-w-0 truncate font-mono text-fg">{i.targetId.slice(-16)}</code>
                <span className="text-fg-subtle">({i.status})</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Conflict Center — TASK-CONFLICT-007
// ---------------------------------------------------------------------------

const CONFLICT_TYPE_TONE: Record<string, "warn" | "agent" | "danger" | "neutral"> = {
  ownership: "warn",
  semantic: "agent",
  dependency: "warn",
  verification: "danger",
};

function ConflictCenter({ workspaceId }: { workspaceId: string }) {
  const [conflicts, setConflicts] = useState<SemanticConflict[]>([]);
  const [loading, setLoading] = useState(true);
  const [resolving, setResolving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    const result = await window.conflux.conflict.list({ workspaceId, status: "open" });
    setLoading(false);
    if (result.ok) {
      setConflicts(result.data.conflicts);
      setError(null);
    } else {
      setError(result.error.message);
    }
  }, [workspaceId]);

  useEffect(() => {
    void refresh();
    const unsub = window.conflux.events.onAgentEvent(() => void refresh());
    return unsub;
  }, [refresh]);

  const handleResolve = useCallback(
    async (conflictId: string) => {
      setResolving(conflictId);
      const result = await window.conflux.conflict.resolve({ workspaceId, conflictId });
      setResolving(null);
      if (result.ok) toast.success("Conflict marked as resolved");
      else setError(result.error.message);
      await refresh();
    },
    [workspaceId, refresh],
  );

  return (
    <section id="conflict-center" aria-label="Semantic Conflicts" className="pb-2">
      <SectionHeader icon={Swords} title="Semantic Conflicts" count={conflicts.length} />
      {error ? <SectionError message={error} /> : null}
      {loading && conflicts.length === 0 && <SkeletonRows rows={2} className="px-3 py-0" />}
      {!loading && conflicts.length === 0 && (
        <EmptyState
          compact
          icon={<Check />}
          title="No open conflicts"
          description="The coordination layer will surface agent write conflicts here."
        />
      )}
      {conflicts.length > 0 && (
        <ul className="flex flex-col gap-1.5 px-2" aria-label="Open conflicts">
          {conflicts.map((conflict) => {
            const isResolving = resolving === conflict.conflictId;
            return (
              <li
                key={conflict.conflictId}
                id={`conflict-${conflict.conflictId}`}
                className="conflict-reveal animate-list-item flex flex-col gap-1.5 rounded-md border border-warn/40 border-l-2 border-l-warn bg-surface-base/40 px-2.5 py-2 text-sm"
              >
                {/* Reason */}
                <div className="flex items-start gap-2">
                  <Badge tone={CONFLICT_TYPE_TONE[conflict.conflictType] ?? "neutral"} className="mt-px shrink-0">
                    {sentenceCase(conflict.conflictType)}
                  </Badge>
                  <span className="min-w-0 flex-1 text-fg">{conflict.summary}</span>
                </div>
                {/* Resource */}
                <div className="flex items-center gap-1.5 text-xs text-fg-muted">
                  <MapPin className="size-3 shrink-0 text-warn" aria-label="Resource" />
                  <span className="min-w-0 truncate font-mono" title={conflict.resourceKey}>
                    {conflict.resourceKey}
                  </span>
                </div>
                {conflict.suggestion && (
                  <div className="flex items-start gap-1.5 rounded-sm border border-border-subtle bg-surface-sunken px-2 py-1 text-xs text-fg-muted">
                    <Lightbulb className="mt-px size-3 shrink-0 text-info" aria-label="Suggestion" />
                    <span>{conflict.suggestion}</span>
                  </div>
                )}
                {/* Participants */}
                {conflict.involvedRunIds.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1 text-2xs text-fg-subtle">
                    <Bot className="size-3 text-agent" aria-hidden="true" />
                    Runs:{" "}
                    {conflict.involvedRunIds.map((id) => (
                      <code key={id} className="rounded-sm bg-surface-sunken px-1 font-mono text-fg-muted">
                        …{id.slice(-10)}
                      </code>
                    ))}
                  </div>
                )}
                {/* Resolution action */}
                <div className="flex items-center">
                  <Button
                    variant="success"
                    size="xs"
                    id={`conflict-resolve-${conflict.conflictId}`}
                    disabled={isResolving}
                    loading={isResolving}
                    onClick={() => void handleResolve(conflict.conflictId)}
                  >
                    {!isResolving && <Check />}
                    {isResolving ? "Resolving…" : "Mark Resolved"}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Main CoordinationPanel export
// ---------------------------------------------------------------------------

/**
 * Coordination sidebar panel (TASK-INTENT-005, TASK-OWNERSHIP-006,
 * TASK-DEPENDENCY-007, TASK-CONFLICT-007). Shows:
 * - Active agent intents and their declared scope
 * - Active ownership claims (files + symbols) grouped by run
 * - Dependency edges with click-to-traverse impact highlighting
 * - Open semantic conflicts with one-click resolution
 *
 * All data comes from the existing local IPC channels (intent:list, claim:list,
 * dependency:list/traverseImpact, conflict:list/resolve) — no new IPC added.
 * The side bar renders the "Coordination" PanelHeader above this component.
 */
export function CoordinationPanel({ workspaceId }: CoordinationPanelProps): JSX.Element {
  return (
    <div id="coordination-panel" className="flex h-full min-h-0 flex-col overflow-auto bg-surface-raised py-1 text-fg">
      <IntentsSection workspaceId={workspaceId} />
      <ClaimsSection workspaceId={workspaceId} />
      <DependencyGraph workspaceId={workspaceId} />
      <ConflictCenter workspaceId={workspaceId} />
    </div>
  );
}
