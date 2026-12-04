import React, { useEffect, useMemo } from "react";
import {
  Search,
  RefreshCw,
  FileText,
  Wrench,
  FlaskConical,
  GitCommitHorizontal,
  Bot,
  User,
  Fingerprint,
  TriangleAlert,
  History,
} from "lucide-react";
import { useProvenanceStore } from "./provenanceStore";
import type { ChangeProvenance, ProvenanceTargetType, ProvenanceActorType } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { Input } from "../components/ui/input";
import { EmptyState } from "../components/ui/empty-state";
import { SkeletonRows } from "../components/ui/skeleton";
import { AgentMark, HumanAvatar } from "../components/ui/avatar";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { sentenceCase } from "../lib/format";

interface ProvenanceInspectorProps {
  workspaceId: string | null;
}

const TARGET_TYPES: Array<{ id: ProvenanceTargetType | "all"; label: string }> = [
  { id: "all", label: "All Targets" },
  { id: "file", label: "Files" },
  { id: "tool_call", label: "Tool Calls" },
  { id: "verification", label: "Verification" },
  { id: "git_revision", label: "Git Commits" },
];

const ACTOR_TYPES: Array<{ id: ProvenanceActorType | "all"; label: string }> = [
  { id: "all", label: "All Actors" },
  { id: "agent", label: "Agent" },
  { id: "user", label: "Human" },
];

type TargetTone = "info" | "warn" | "success" | "agent" | "neutral";
interface TargetSpec {
  icon: React.ElementType;
  tone: TargetTone;
  /** Static class so Tailwind can see it. */
  text: string;
}

const TARGET_SPEC: Record<string, TargetSpec> = {
  file: { icon: FileText, tone: "info", text: "text-info" },
  tool_call: { icon: Wrench, tone: "warn", text: "text-warn" },
  verification: { icon: FlaskConical, tone: "success", text: "text-success" },
  git_revision: { icon: GitCommitHorizontal, tone: "agent", text: "text-agent" },
};

const FALLBACK_TARGET_SPEC: TargetSpec = { icon: Fingerprint, tone: "neutral", text: "text-neutral" };

function targetSpec(type: string): TargetSpec {
  return TARGET_SPEC[type] ?? FALLBACK_TARGET_SPEC;
}

/** Pill-style filter toggle used for target/actor facets. */
function FilterPill({
  active,
  onClick,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { active: boolean }): JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex h-6 shrink-0 items-center rounded-pill border px-2 text-xs transition-ui outline-none focus-visible:shadow-[var(--focus-ring)]",
        active ? "border-border-strong bg-surface-selected text-fg" : "border-transparent text-fg-muted hover:bg-surface-hover hover:text-fg",
      )}
      {...props}
    >
      {children}
    </button>
  );
}

/**
 * Change Provenance Inspector (Section 47, docs/ui-ux.md provenance). Audit trail
 * tracking actor, agent, tool, intent, verification, and git revisions. The side
 * bar renders the "Provenance" PanelHeader above this component.
 */
export const ProvenanceInspector: React.FC<ProvenanceInspectorProps> = ({ workspaceId }) => {
  const {
    items,
    stats,
    isLoading,
    error,
    targetTypeFilter,
    actorTypeFilter,
    searchQuery,
    selectedProvenance,
    setWorkspace,
    fetchProvenance,
    fetchStats,
    setTargetTypeFilter,
    setActorTypeFilter,
    setSearchQuery,
    setSelectedProvenance,
  } = useProvenanceStore();

  useEffect(() => {
    setWorkspace(workspaceId);
  }, [workspaceId, setWorkspace]);

  const filteredItems = useMemo(() => {
    if (!searchQuery.trim()) return items;
    const q = searchQuery.toLowerCase();
    return items.filter(
      (item) =>
        item.targetIdentifier.toLowerCase().includes(q) ||
        item.action.toLowerCase().includes(q) ||
        (item.agentName && item.agentName.toLowerCase().includes(q)) ||
        (item.toolName && item.toolName.toLowerCase().includes(q)) ||
        (item.gitCommitSha && item.gitCommitSha.toLowerCase().includes(q)) ||
        item.provenanceId.toLowerCase().includes(q),
    );
  }, [items, searchQuery]);

  const isFiltered = searchQuery.trim().length > 0 || targetTypeFilter !== "all" || actorTypeFilter !== "all";

  return (
    <div data-testid="provenance-panel" className="provenance-panel flex h-full min-h-0 flex-col overflow-hidden bg-surface-raised text-fg">
      {/* Search + refresh */}
      <div className="flex items-center gap-1.5 border-b border-border-subtle px-3 py-2">
        <Input
          data-testid="provenance-search-input"
          size="sm"
          leading={<Search />}
          placeholder="Search by file, tool, commit, or actor..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          aria-label="Search provenance events"
        />
        {searchQuery && (
          <Button variant="ghost" size="xs" onClick={() => setSearchQuery("")}>
            Clear
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          className="shrink-0"
          disabled={isLoading}
          loading={isLoading}
          onClick={() => {
            void fetchProvenance();
            void fetchStats();
          }}
        >
          {!isLoading && <RefreshCw />}
          {isLoading ? "Refreshing..." : "Refresh"}
        </Button>
      </div>

      {/* Stats summary bar */}
      {stats && (
        <div
          data-testid="provenance-stats-bar"
          className="flex flex-wrap items-center gap-x-3 gap-y-0.5 border-b border-border-subtle px-3 py-1.5 text-2xs text-fg-subtle tabular-nums"
        >
          <span className="shrink-0">
            <strong className="font-medium text-fg-muted">Total:</strong> {stats.totalEvents}
          </span>
          <span className="shrink-0 text-agent">
            <strong className="font-medium">Agent:</strong> {stats.agentEvents}
          </span>
          <span className="shrink-0 text-info">
            <strong className="font-medium">Human:</strong> {stats.userEvents}
          </span>
          <span className="shrink-0">
            <strong className="font-medium text-fg-muted">Files:</strong> {stats.fileChanges}
          </span>
          <span className="shrink-0">
            <strong className="font-medium text-fg-muted">Tools:</strong> {stats.toolExecutions}
          </span>
          <span className="shrink-0">
            <strong className="font-medium text-fg-muted">Verifications:</strong> {stats.verificationEvents}
          </span>
          <span className="shrink-0">
            <strong className="font-medium text-fg-muted">Commits:</strong> {stats.gitEvents}
          </span>
        </div>
      )}

      {/* Facets */}
      <div className="flex flex-col gap-1 border-b border-border-subtle px-2 py-1.5">
        <div className="flex flex-wrap items-center gap-0.5" role="group" aria-label="Filter by target">
          {TARGET_TYPES.map((t) => (
            <FilterPill key={t.id} data-testid={`filter-target-${t.id}`} active={targetTypeFilter === t.id} onClick={() => setTargetTypeFilter(t.id)}>
              {t.label}
            </FilterPill>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-0.5" role="group" aria-label="Filter by actor">
          {ACTOR_TYPES.map((a) => (
            <FilterPill key={a.id} data-testid={`filter-actor-${a.id}`} active={actorTypeFilter === a.id} onClick={() => setActorTypeFilter(a.id)}>
              {a.id === "agent" ? <Bot className="mr-1 size-3" aria-hidden="true" /> : null}
              {a.id === "user" ? <User className="mr-1 size-3" aria-hidden="true" /> : null}
              {a.label}
            </FilterPill>
          ))}
        </div>
      </div>

      {/* Error display */}
      {error && (
        <p role="alert" className="mx-3 mt-2 flex items-start gap-1.5 rounded-md border border-danger/40 bg-danger-bg px-2 py-1.5 text-xs text-danger">
          <TriangleAlert className="mt-px size-3 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}

      {/* Events timeline list */}
      <div data-testid="provenance-list" className="min-h-0 flex-1 overflow-auto py-1">
        {filteredItems.length === 0 ? (
          isLoading ? (
            <div data-testid="provenance-empty-state" className="px-1">
              <SkeletonRows rows={5} />
              <p className="sr-only-a11y">Loading provenance events...</p>
            </div>
          ) : (
            <EmptyState
              compact
              data-testid="provenance-empty-state"
              icon={<History />}
              title="No provenance events found."
              description={
                !workspaceId
                  ? "Open a folder to start recording change provenance."
                  : isFiltered
                    ? "No events match the current search or filters."
                    : "Agent and human changes, tool calls, verifications and commits will be recorded here."
              }
              action={
                isFiltered ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      setSearchQuery("");
                      setTargetTypeFilter("all");
                      setActorTypeFilter("all");
                    }}
                  >
                    Clear filters
                  </Button>
                ) : undefined
              }
            />
          )
        ) : (
          <ul className="flex flex-col gap-0.5 px-1" aria-label="Provenance events">
            {filteredItems.map((item) => (
              <li key={item.provenanceId}>
                <ProvenanceCard
                  item={item}
                  isSelected={selectedProvenance?.provenanceId === item.provenanceId}
                  onSelect={() => setSelectedProvenance(item)}
                />
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Detail Inspector Modal / Drawer */}
      {selectedProvenance && <ProvenanceDetailModal item={selectedProvenance} onClose={() => setSelectedProvenance(null)} />}
    </div>
  );
};

interface ProvenanceCardProps {
  item: ChangeProvenance;
  isSelected: boolean;
  onSelect: () => void;
}

const ProvenanceCard: React.FC<ProvenanceCardProps> = ({ item, isSelected, onSelect }) => {
  const timeStr = new Date(item.timestamp).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const spec = targetSpec(item.targetType);
  const TargetIcon = spec.icon;
  const isAgent = item.actorType === "agent";

  return (
    <button
      type="button"
      data-testid={`provenance-card-${item.provenanceId}`}
      aria-pressed={isSelected}
      onClick={onSelect}
      className={cn(
        "flex w-full flex-col gap-1 rounded-md border px-2 py-1.5 text-left text-sm transition-ui outline-none focus-visible:shadow-[var(--focus-ring)]",
        isSelected ? "border-border-strong bg-surface-selected" : "border-transparent hover:bg-surface-hover",
      )}
    >
      <div className="flex items-center gap-1.5">
        <TargetIcon className={cn("size-3.5 shrink-0", spec.text)} aria-hidden="true" />
        <Badge tone={spec.tone}>{sentenceCase(item.targetType)}</Badge>
        <Badge tone="outline" className="normal-case tracking-normal">
          {item.action}
        </Badge>
        <span className="ml-auto shrink-0 font-mono text-2xs tabular-nums text-fg-subtle">{timeStr}</span>
      </div>

      <span className="min-w-0 truncate font-mono text-sm font-medium text-fg" title={item.targetIdentifier}>
        {item.targetIdentifier}
      </span>

      <div className="flex min-w-0 items-center gap-2 text-2xs text-fg-subtle">
        <span className={cn("inline-flex min-w-0 items-center gap-1 font-medium", isAgent ? "text-agent" : "text-info")}>
          {isAgent ? <AgentMark name={item.agentName ?? "Agent"} size="xs" /> : <HumanAvatar name="Human" size="xs" />}
          <span className="truncate">{isAgent ? `Agent${item.agentName ? ` (${item.agentName})` : ""}` : "Human"}</span>
        </span>
        {item.toolName && (
          <span className="inline-flex min-w-0 items-center gap-1 text-warn">
            <Wrench className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">Tool: {item.toolName}</span>
          </span>
        )}
        {item.verificationStatus && (
          <Badge tone={item.verificationStatus === "passed" ? "success" : "danger"} size="sm">
            {sentenceCase(item.verificationStatus)}
          </Badge>
        )}
        {item.gitCommitSha && (
          <span className="inline-flex items-center gap-1 font-mono text-agent">
            <GitCommitHorizontal className="size-3 shrink-0" aria-hidden="true" />
            commit:{item.gitCommitSha.slice(0, 7)}
          </span>
        )}
      </div>
    </button>
  );
};

interface ProvenanceDetailModalProps {
  item: ChangeProvenance;
  onClose: () => void;
}

const ProvenanceDetailModal: React.FC<ProvenanceDetailModalProps> = ({ item, onClose }) => {
  const isAgent = item.actorType === "agent";
  const preClass = "m-0 max-h-[100px] overflow-auto rounded-sm border border-border-subtle bg-surface-sunken p-2 font-mono text-2xs text-fg-muted";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent size="md" data-testid="provenance-detail-modal" aria-describedby="provenance-detail-desc">
        <DialogHeader>
          <DialogTitle>Provenance Event Details</DialogTitle>
          <DialogDescription id="provenance-detail-desc">
            Who changed what, with which tool, and how it was verified.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3">
          <dl className="grid grid-cols-[120px_1fr] gap-y-1.5 text-sm">
            <dt className="text-fg-subtle">ID:</dt>
            <dd className="break-all font-mono text-2xs text-fg-muted">{item.provenanceId}</dd>

            <dt className="text-fg-subtle">Target:</dt>
            <dd className="break-all font-mono text-fg">
              [{item.targetType}] {item.targetIdentifier}
            </dd>

            <dt className="text-fg-subtle">Action:</dt>
            <dd className="text-fg-muted">{item.action}</dd>

            <dt className="text-fg-subtle">Actor:</dt>
            <dd className={cn("inline-flex items-center gap-1.5", isAgent ? "text-agent" : "text-info")}>
              {isAgent ? <Bot className="size-3.5" aria-hidden="true" /> : <User className="size-3.5" aria-hidden="true" />}
              <span>
                {item.actorType} {item.agentName ? `(${item.agentName})` : ""} {item.agentModel ? `[${item.agentModel}]` : ""}
              </span>
            </dd>

            {item.runId && (
              <>
                <dt className="text-fg-subtle">Run ID:</dt>
                <dd className="break-all font-mono text-2xs text-fg-muted">{item.runId}</dd>
              </>
            )}

            {item.taskId && (
              <>
                <dt className="text-fg-subtle">Task ID:</dt>
                <dd className="break-all font-mono text-2xs text-fg-muted">{item.taskId}</dd>
              </>
            )}

            {item.toolName && (
              <>
                <dt className="text-fg-subtle">Tool:</dt>
                <dd className="text-warn">
                  {item.toolName} {item.toolCallId ? `(${item.toolCallId})` : ""}
                </dd>
              </>
            )}

            {item.verificationStatus && (
              <>
                <dt className="text-fg-subtle">Verification:</dt>
                <dd className={item.verificationStatus === "passed" ? "text-success" : "text-danger"}>
                  {item.verificationStatus} {item.verificationRunId ? `(${item.verificationRunId})` : ""}
                </dd>
              </>
            )}

            {item.gitCommitSha && (
              <>
                <dt className="text-fg-subtle">Git Commit:</dt>
                <dd className="break-all font-mono text-2xs text-agent">
                  {item.gitCommitSha} {item.gitBranch ? `on ${item.gitBranch}` : ""}
                </dd>
              </>
            )}

            <dt className="text-fg-subtle">Timestamp:</dt>
            <dd className="font-mono text-2xs tabular-nums text-fg-muted">{new Date(item.timestamp).toISOString()}</dd>
          </dl>

          {item.beforeState !== undefined && item.beforeState !== null && (
            <div className="flex flex-col gap-1">
              <span className="text-label text-danger">Before State:</span>
              <pre className={preClass}>{item.beforeState}</pre>
            </div>
          )}

          {item.afterState !== undefined && item.afterState !== null && (
            <div className="flex flex-col gap-1">
              <span className="text-label text-success">After State / Result:</span>
              <pre className={preClass}>{item.afterState}</pre>
            </div>
          )}

          {Object.keys(item.metadata).length > 0 && (
            <div className="flex flex-col gap-1">
              <span className="text-label">Metadata:</span>
              <pre className={preClass}>{JSON.stringify(item.metadata, null, 2)}</pre>
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="primary" size="sm" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
