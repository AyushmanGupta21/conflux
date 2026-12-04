import { useEffect, useState } from "react";
import {
  ScrollText,
  ShieldCheck,
  ShieldAlert,
  Download,
  Search,
  X,
  CircleAlert,
  CircleCheck,
  CircleX,
  Ban,
  Info,
  Link2,
  LockKeyhole,
} from "lucide-react";
import type { AuditCategory, AuditEvent, AuditEventStatus } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { sentenceCase } from "../lib/format";
import { Button } from "../components/ui/button";
import { Badge, type BadgeProps } from "../components/ui/badge";
import { Tooltip } from "../components/ui/tooltip";
import { Input } from "../components/ui/input";
import { EmptyState } from "../components/ui/empty-state";
import { SkeletonRows } from "../components/ui/skeleton";
import { Separator } from "../components/ui/separator";
import { useAuditStore } from "./auditStore";

interface AuditLogPanelProps {
  workspaceId: string;
}

const CATEGORIES: { label: string; value: AuditCategory | "all" }[] = [
  { label: "All", value: "all" },
  { label: "Auth", value: "auth" },
  { label: "Policy", value: "policy" },
  { label: "Approval", value: "approval" },
  { label: "Tool", value: "tool" },
  { label: "Git", value: "git" },
  { label: "Deploy", value: "deployment" },
  { label: "Secret", value: "secret" },
  { label: "Agent", value: "agent" },
];

const CATEGORY_TONE: Record<AuditCategory, NonNullable<BadgeProps["tone"]>> = {
  auth: "live",
  policy: "info",
  approval: "warn",
  tool: "success",
  git: "neutral",
  deployment: "outline",
  secret: "danger",
  agent: "agent",
};

const STATUS_SPEC: Record<AuditEventStatus, { icon: React.ElementType; tone: string; label: string }> = {
  success: { icon: CircleCheck, tone: "text-success", label: "Success" },
  denied: { icon: Ban, tone: "text-warn", label: "Denied" },
  failure: { icon: CircleX, tone: "text-danger", label: "Failure" },
};

const SELECT_CLASS =
  "h-7 min-w-0 rounded-md border border-border bg-surface-sunken px-2 text-sm text-fg transition-ui outline-none hover:border-border-strong focus:border-border-focus disabled:cursor-not-allowed disabled:opacity-50";

function shortHash(hash: string): string {
  return `${hash.slice(0, 8)}…${hash.slice(-6)}`;
}

/**
 * Audit Trail Explorer (Section 64, TASK-AUDIT-001..009): tamper-evident SHA-256 chained
 * log for the workspace. Filters by category / status / free text, inspects a record
 * (hash chaining, redacted metadata), verifies chain integrity and exports JSON/CSV.
 * Lives in the primary side bar, so rows are dense two-line entries and the detail
 * drawer stacks below the list.
 */
export function AuditLogPanel({ workspaceId }: AuditLogPanelProps): JSX.Element {
  const {
    events,
    totalCount,
    selectedEvent,
    filter,
    verificationResult,
    isVerifying,
    isLoading,
    isExporting,
    error,
    exportNotification,
    setFilter,
    fetchEvents,
    selectEvent,
    verifyIntegrity,
    exportEvents,
    clearMessages,
  } = useAuditStore();

  const [selectedCategory, setSelectedCategory] = useState<AuditCategory | "all">("all");
  const [searchInput, setSearchInput] = useState("");
  const [selectedStatus, setSelectedStatus] = useState<AuditEventStatus | "all">("all");

  useEffect(() => {
    void fetchEvents(workspaceId);
  }, [workspaceId, fetchEvents]);

  const handleCategoryChange = (cat: AuditCategory | "all") => {
    setSelectedCategory(cat);
    const updatedCategory = cat === "all" ? undefined : cat;
    setFilter({ category: updatedCategory, offset: 0 });
    void fetchEvents(workspaceId);
  };

  const handleSearchChange = (query: string) => {
    setSearchInput(query);
    setFilter({ query: query.trim() || undefined, offset: 0 });
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void fetchEvents(workspaceId);
  };

  const handleStatusChange = (status: AuditEventStatus | "all") => {
    setSelectedStatus(status);
    const updatedStatus = status === "all" ? undefined : status;
    setFilter({ status: updatedStatus, offset: 0 });
    void fetchEvents(workspaceId);
  };

  const handleVerifyChain = async () => {
    await verifyIntegrity(workspaceId);
  };

  const isFiltered = Boolean(filter.category || filter.status || filter.query);
  const selectedStatusSpec = selectedEvent ? STATUS_SPEC[selectedEvent.status] : null;
  const SelectedStatusIcon = selectedStatusSpec?.icon ?? null;

  return (
    <div data-testid="audit-log-panel" className="flex h-full min-h-0 flex-col bg-surface-raised text-fg">
      {/* Panel Header */}
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-border-subtle px-3 py-2">
        <div className="flex items-center gap-2">
          <ScrollText className="size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
          <h2 className="text-label truncate">Audit Trail Explorer</h2>
          <Badge tone="outline" className="tabular-nums normal-case tracking-normal">
            {totalCount} events
          </Badge>
        </div>
        <p className="text-2xs text-fg-subtle">Tamper-evident log: every record is hash-chained to the one before it.</p>

        {/* Action Buttons */}
        <div className="flex flex-wrap items-center gap-1">
          <Tooltip content="Re-hash every record and verify the prevHash links">
            <Button
              variant="secondary"
              size="xs"
              data-testid="audit-verify-chain-btn"
              onClick={() => void handleVerifyChain()}
              disabled={isVerifying}
              loading={isVerifying}
            >
              {isVerifying ? null : <ShieldCheck />}
              {isVerifying ? "Verifying..." : "Verify Chain"}
            </Button>
          </Tooltip>
          <Button
            variant="ghost"
            size="xs"
            data-testid="audit-export-json-btn"
            onClick={() => void exportEvents(workspaceId, "json")}
            disabled={isExporting}
          >
            <Download /> Export JSON
          </Button>
          <Button
            variant="ghost"
            size="xs"
            data-testid="audit-export-csv-btn"
            onClick={() => void exportEvents(workspaceId, "csv")}
            disabled={isExporting}
          >
            <Download /> Export CSV
          </Button>
        </div>
      </div>

      {/* Verification Status Banner */}
      {verificationResult ? (
        <div
          data-testid="audit-verification-banner"
          role={verificationResult.valid ? "status" : "alert"}
          className={cn(
            "flex shrink-0 items-start gap-2 border-b border-border-subtle px-3 py-1.5 text-xs animate-slide-down",
            verificationResult.valid ? "bg-success-bg text-success" : "bg-danger-bg text-danger",
          )}
        >
          {verificationResult.valid ? (
            <ShieldCheck className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          )}
          <span className="min-w-0 flex-1 font-medium">
            {verificationResult.valid
              ? `Cryptographic Chain Verified: All ${verificationResult.checkedCount} records intact with unbroken SHA-256 links.`
              : `CHAIN TAMPERING DETECTED: Corrupted event ID ${verificationResult.corruptedEventId ?? "unknown"} failed hash verification.`}
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            className="-my-1 shrink-0"
            aria-label="Dismiss verification result"
            onClick={() => useAuditStore.setState({ verificationResult: null })}
          >
            <X />
          </Button>
        </div>
      ) : null}

      {/* Error or Notification Banner */}
      {error || exportNotification ? (
        <div
          role={error ? "alert" : "status"}
          className={cn(
            "flex shrink-0 items-start gap-2 border-b border-border-subtle px-3 py-1.5 text-xs animate-slide-down",
            error ? "bg-danger-bg text-danger" : "bg-info-bg text-info",
          )}
        >
          {error ? (
            <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          )}
          <span className="min-w-0 flex-1">{error || exportNotification}</span>
          <Button variant="ghost" size="icon-sm" className="-my-1 shrink-0" aria-label="Dismiss message" onClick={clearMessages}>
            <X />
          </Button>
        </div>
      ) : null}

      {/* Filter Toolbar */}
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-border-subtle px-3 py-2">
        {/* Category Pills */}
        <div className="flex flex-wrap gap-1" role="group" aria-label="Filter by category">
          {CATEGORIES.map((cat) => {
            const isSelected = selectedCategory === cat.value;
            return (
              <button
                key={cat.value}
                type="button"
                data-testid={`audit-filter-cat-${cat.value}`}
                aria-pressed={isSelected}
                onClick={() => handleCategoryChange(cat.value)}
                disabled={isLoading}
                className={cn(
                  "inline-flex h-5 items-center rounded-pill border px-2 text-2xs font-medium whitespace-nowrap transition-ui outline-none focus-visible:shadow-[var(--focus-ring)] disabled:opacity-50",
                  isSelected
                    ? "border-border-strong bg-surface-selected text-fg"
                    : "border-transparent text-fg-muted hover:bg-surface-hover hover:text-fg",
                )}
              >
                {cat.label}
              </button>
            );
          })}
        </div>

        {/* Search & Status Filter */}
        <form onSubmit={handleSearchSubmit} className="flex flex-col gap-1.5" role="search" aria-label="Search audit events">
          <Input
            type="text"
            size="sm"
            data-testid="audit-search-input"
            aria-label="Search audit events"
            leading={<Search />}
            value={searchInput}
            onChange={(e) => handleSearchChange(e.target.value)}
            placeholder="Search action, actor, resource ID, hash..."
            spellCheck={false}
          />
          <div className="flex items-center gap-1.5">
            <select
              data-testid="audit-status-select"
              aria-label="Filter by status"
              value={selectedStatus}
              onChange={(e) => handleStatusChange(e.target.value as AuditEventStatus | "all")}
              disabled={isLoading}
              className={cn(SELECT_CLASS, "flex-1")}
            >
              <option value="all">All Statuses</option>
              <option value="success">Success</option>
              <option value="denied">Denied</option>
              <option value="failure">Failure</option>
            </select>
            <Button type="submit" variant="secondary" size="sm" data-testid="audit-search-btn" disabled={isLoading}>
              Search
            </Button>
          </div>
        </form>
      </div>

      {/* Main Content Area: Events List & Detail Drawer */}
      <div className="flex min-h-0 flex-1 flex-col">
        {/* Events List */}
        <div data-testid="audit-events-list" className="min-h-0 flex-1 overflow-auto" aria-busy={isLoading || undefined}>
          {isLoading ? (
            <SkeletonRows rows={8} />
          ) : events.length === 0 ? (
            <EmptyState
              compact
              icon={<ScrollText />}
              title="No audit events found"
              description={
                isFiltered
                  ? "No records match the current category, status, or search filters."
                  : "Operations such as authentication, policy updates, tool runs, and git pushes will appear here."
              }
            />
          ) : (
            <ul className="py-1" aria-label="Audit events">
              {events.map((ev) => {
                const isSelected = selectedEvent?.eventId === ev.eventId;
                const statusSpec = STATUS_SPEC[ev.status];
                const StatusIconGlyph = statusSpec.icon;
                const dateStr = new Date(ev.timestamp).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                });

                return (
                  <li key={ev.eventId}>
                    <button
                      type="button"
                      data-testid={`audit-event-row-${ev.eventId}`}
                      aria-pressed={isSelected}
                      onClick={() => selectEvent(isSelected ? null : ev)}
                      className={cn(
                        "flex w-full flex-col gap-0.5 px-3 py-1.5 text-left transition-ui outline-none focus-visible:shadow-[inset_var(--focus-ring)]",
                        isSelected ? "bg-surface-selected" : "hover:bg-surface-hover",
                      )}
                    >
                      <span className="flex items-center gap-1.5">
                        <span className="font-mono text-2xs tabular-nums text-fg-subtle">{dateStr}</span>
                        <Badge tone={CATEGORY_TONE[ev.category] ?? "neutral"} size="sm">
                          {sentenceCase(ev.category)}
                        </Badge>
                        <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg">{ev.action}</span>
                      </span>
                      <span className="flex items-center gap-1.5 text-2xs text-fg-subtle">
                        <StatusIconGlyph className={cn("size-3 shrink-0", statusSpec.tone)} aria-label={statusSpec.label} />
                        <span className={cn("font-medium", statusSpec.tone)}>{ev.status}</span>
                        <span className="opacity-70">·</span>
                        <span className="min-w-0 truncate">
                          [{ev.actor.type}] {ev.actor.name ?? ev.actor.id}
                        </span>
                        <span
                          className="ml-auto shrink-0 font-mono tabular-nums"
                          title={`Hash: ${ev.hash}\nPrevHash: ${ev.prevHash ?? "GENESIS"}`}
                        >
                          {shortHash(ev.hash)}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Event Detail Drawer */}
        {selectedEvent && selectedStatusSpec ? (
          <section
            data-testid="audit-event-detail-drawer"
            aria-label="Event record details"
            className="flex max-h-[55%] min-h-0 shrink-0 flex-col border-t border-border bg-surface-base animate-slide-up"
          >
            <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border-subtle px-3">
              <h3 className="text-label truncate">Event Record Details</h3>
              <Tooltip content="Close details">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="ml-auto"
                  data-testid="audit-close-detail-btn"
                  aria-label="Close event details"
                  onClick={() => selectEvent(null)}
                >
                  <X />
                </Button>
              </Tooltip>
            </div>

            <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto px-3 py-2 text-xs">
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                <dt className="text-fg-subtle">Event ID:</dt>
                <dd className="truncate font-mono text-2xs tabular-nums text-fg" title={selectedEvent.eventId}>
                  {selectedEvent.eventId}
                </dd>
                <dt className="text-fg-subtle">Timestamp:</dt>
                <dd className="font-mono text-2xs tabular-nums text-fg">
                  {new Date(selectedEvent.timestamp).toISOString()} ({selectedEvent.timestamp})
                </dd>
                <dt className="text-fg-subtle">Action:</dt>
                <dd className="truncate font-mono font-semibold text-info">{selectedEvent.action}</dd>
                <dt className="text-fg-subtle">Actor:</dt>
                <dd className="text-fg">
                  [{selectedEvent.actor.type}] {selectedEvent.actor.name ?? selectedEvent.actor.id} (ID: {selectedEvent.actor.id})
                </dd>
                <dt className="text-fg-subtle">Status:</dt>
                <dd className={cn("inline-flex items-center gap-1 font-semibold", selectedStatusSpec.tone)}>
                  {SelectedStatusIcon ? <SelectedStatusIcon className="size-3" aria-hidden="true" /> : null}
                  {sentenceCase(selectedEvent.status)}
                </dd>
                {selectedEvent.resourceId ? (
                  <>
                    <dt className="text-fg-subtle">Resource:</dt>
                    <dd className="truncate font-mono text-2xs text-fg">
                      {selectedEvent.resourceType ? `${selectedEvent.resourceType}: ` : ""}
                      {selectedEvent.resourceId}
                    </dd>
                  </>
                ) : null}
              </dl>

              <Separator />

              {/* Cryptographic Chain Details */}
              <div className="flex flex-col gap-1.5">
                <h4 className="inline-flex items-center gap-1.5 text-label">
                  <Link2 className="size-3" aria-hidden="true" /> Cryptographic Chaining
                </h4>
                <div className="flex flex-col gap-0.5">
                  <span className="text-fg-subtle">Current Record SHA-256:</span>
                  <code className="block break-all rounded-sm border border-border-subtle bg-surface-sunken px-1.5 py-1 font-mono text-2xs text-success">
                    {selectedEvent.hash}
                  </code>
                </div>
                <div className="flex flex-col gap-0.5">
                  <span className="text-fg-subtle">Previous Record Hash (prevHash):</span>
                  <code
                    className={cn(
                      "block break-all rounded-sm border border-border-subtle bg-surface-sunken px-1.5 py-1 font-mono text-2xs",
                      selectedEvent.prevHash ? "text-info" : "text-fg-subtle",
                    )}
                  >
                    {selectedEvent.prevHash ?? "GENESIS (Root Event)"}
                  </code>
                </div>
              </div>

              <Separator />

              {/* Metadata Inspector (Scrubbed / Redacted) */}
              <div className="flex min-h-0 flex-col gap-1">
                <div className="flex items-center gap-2">
                  <h4 className="text-label">Sanitized Metadata</h4>
                  <Badge tone="success" size="sm" className="ml-auto">
                    <LockKeyhole aria-hidden="true" /> Secrets Redacted
                  </Badge>
                </div>
                <pre className="m-0 max-h-40 overflow-auto rounded-sm border border-border-subtle bg-surface-sunken p-2 font-mono text-2xs text-fg">
                  {JSON.stringify(selectedEvent.metadata, null, 2)}
                </pre>
              </div>
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}
