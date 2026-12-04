import React, { useState, useMemo } from "react";
import {
  ScrollText,
  Search,
  RefreshCw,
  Download,
  X,
  CircleX,
  TriangleAlert,
  Info,
  ShieldAlert,
  SearchX,
  Circle,
} from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Badge, type BadgeProps } from "../components/ui/badge";
import { Tooltip } from "../components/ui/tooltip";
import { Input } from "../components/ui/input";
import { EmptyState } from "../components/ui/empty-state";
import { PanelHeader } from "../components/ui/resizable";
import { sentenceCase } from "../lib/format";

export interface EnterpriseAuditEntry {
  id: string;
  timestamp: number;
  action: string;
  actor: string;
  category: string;
  severity: "info" | "warn" | "error" | "security";
  details?: Record<string, unknown> | undefined;
}

export interface EnterpriseAuditViewProps {
  entries?: EnterpriseAuditEntry[] | undefined;
  onRefresh?: (() => void) | undefined;
  onExport?: ((format: "json" | "csv") => void) | undefined;
}

const SEVERITY_SPEC: Record<
  EnterpriseAuditEntry["severity"] | "unknown",
  { tone: NonNullable<BadgeProps["tone"]>; icon: React.ElementType; textTone: string; label: string }
> = {
  error: { tone: "danger", icon: CircleX, textTone: "text-danger", label: "Error" },
  warn: { tone: "warn", icon: TriangleAlert, textTone: "text-warn", label: "Warning" },
  info: { tone: "info", icon: Info, textTone: "text-info", label: "Info" },
  security: { tone: "agent", icon: ShieldAlert, textTone: "text-agent", label: "Security" },
  unknown: { tone: "neutral", icon: Circle, textTone: "text-neutral", label: "Unknown" },
};

const SELECT_CLASS =
  "h-7 min-w-0 rounded-md border border-border bg-surface-sunken px-2 text-sm text-fg transition-ui outline-none hover:border-border-strong focus:border-border-focus disabled:cursor-not-allowed disabled:opacity-50";

/**
 * Enterprise Audit Log Viewer (TASK-ENT-006): org-level audit entries with free-text
 * search, severity filter, JSON/CSV export and an inline detail drawer for the selected
 * record. Entries come in via props; the view is purely presentational.
 */
export const EnterpriseAuditView: React.FC<EnterpriseAuditViewProps> = ({
  entries = [],
  onRefresh,
  onExport,
}) => {
  const [searchQuery, setSearchQuery] = useState("");
  const [severityFilter, setSeverityFilter] = useState<string>("all");
  const [selectedEntry, setSelectedEntry] = useState<EnterpriseAuditEntry | null>(null);

  const filteredEntries = useMemo(() => {
    return entries.filter((entry) => {
      if (severityFilter !== "all" && entry.severity !== severityFilter) {
        return false;
      }
      if (!searchQuery.trim()) return true;

      const q = searchQuery.toLowerCase();
      const matchAction = entry.action?.toLowerCase().includes(q) ?? false;
      const matchActor = entry.actor?.toLowerCase().includes(q) ?? false;
      const matchCategory = entry.category?.toLowerCase().includes(q) ?? false;
      const matchDetail = JSON.stringify(entry.details ?? {}).toLowerCase().includes(q);

      return matchAction || matchActor || matchCategory || matchDetail;
    });
  }, [entries, searchQuery, severityFilter]);

  const handleExport = (format: "json" | "csv") => {
    if (onExport) {
      onExport(format);
      return;
    }

    if (format === "json") {
      const blob = new Blob([JSON.stringify(filteredEntries, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `enterprise-audit-logs-${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } else {
      const headers = "id,timestamp,action,actor,category,severity\n";
      const rows = filteredEntries
        .map(
          (e) =>
            `"${e.id}","${new Date(e.timestamp).toISOString()}","${e.action}","${e.actor}","${e.category}","${e.severity}"`,
        )
        .join("\n");
      const blob = new Blob([headers + rows], { type: "text/csv" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `enterprise-audit-logs-${Date.now()}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    }
  };

  const isFiltered = severityFilter !== "all" || searchQuery.trim().length > 0;
  const hasResults = filteredEntries.length > 0;

  return (
    <div data-testid="enterprise-audit-view" className="flex h-full w-full min-h-0 flex-col bg-surface-raised text-fg">
      {/* Header & Controls */}
      <PanelHeader
        title="Enterprise Audit Log Viewer"
        actions={
          <>
            {onRefresh ? (
              <Tooltip content="Reload audit entries">
                <Button id="enterprise-audit-refresh-btn" variant="ghost" size="xs" onClick={onRefresh}>
                  <RefreshCw /> Refresh
                </Button>
              </Tooltip>
            ) : null}
            <Button
              id="enterprise-audit-export-json-btn"
              variant="ghost"
              size="xs"
              onClick={() => handleExport("json")}
              disabled={!hasResults}
            >
              <Download /> Export JSON
            </Button>
            <Button
              id="enterprise-audit-export-csv-btn"
              variant="ghost"
              size="xs"
              onClick={() => handleExport("csv")}
              disabled={!hasResults}
            >
              <Download /> Export CSV
            </Button>
          </>
        }
      />

      {/* Filter Bar */}
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-border-subtle px-3 py-2">
        <div className="flex items-center gap-1.5">
          <Input
            id="enterprise-audit-search-input"
            type="text"
            size="sm"
            leading={<Search />}
            aria-label="Search audit entries"
            placeholder="Search by action, actor, category..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            spellCheck={false}
            className="flex-1"
          />
          <select
            id="enterprise-audit-severity-select"
            aria-label="Filter by severity"
            value={severityFilter}
            onChange={(e) => setSeverityFilter(e.target.value)}
            className={cn(SELECT_CLASS, "w-[120px] shrink-0")}
          >
            <option value="all">All Severities</option>
            <option value="info">Info</option>
            <option value="warn">Warn</option>
            <option value="error">Error</option>
          </select>
        </div>
        <span className="font-mono text-2xs tabular-nums text-fg-subtle" role="status" aria-live="polite">
          Showing {filteredEntries.length} of {entries.length} recorded events
        </span>
      </div>

      {/* Entries */}
      <div className="min-h-0 flex-1 overflow-auto">
        {!hasResults ? (
          entries.length === 0 ? (
            <EmptyState
              compact
              icon={<ScrollText />}
              title="No audit events found."
              description="Organization-level actions such as policy changes, SSO updates, and SCIM provisioning will appear here."
              action={
                onRefresh ? (
                  <Button variant="secondary" size="sm" onClick={onRefresh}>
                    <RefreshCw /> Refresh
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <EmptyState
              compact
              icon={<SearchX />}
              title="No matching events"
              description="No recorded events match the current search or severity filter."
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setSearchQuery("");
                    setSeverityFilter("all");
                  }}
                >
                  Clear filters
                </Button>
              }
            />
          )
        ) : (
          <ul className="py-1" aria-label="Enterprise audit entries">
            {filteredEntries.map((entry) => {
              const spec = SEVERITY_SPEC[entry.severity] ?? SEVERITY_SPEC.unknown;
              const Icon = spec.icon;
              const isSelected = selectedEntry?.id === entry.id;
              const detailsText = entry.details ? JSON.stringify(entry.details) : "";
              return (
                <li key={entry.id}>
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => setSelectedEntry(entry)}
                    className={cn(
                      "flex w-full flex-col gap-0.5 px-3 py-1.5 text-left transition-ui outline-none focus-visible:shadow-[inset_var(--focus-ring)]",
                      isSelected ? "bg-surface-selected" : "hover:bg-surface-hover",
                    )}
                  >
                    <span className="flex items-center gap-1.5">
                      <Icon className={cn("size-3.5 shrink-0", spec.textTone)} aria-label={spec.label} />
                      <span className="font-mono text-2xs tabular-nums text-fg-subtle">
                        {new Date(entry.timestamp).toLocaleTimeString()}
                      </span>
                      <Badge tone={spec.tone} size="sm">
                        {sentenceCase(entry.severity)}
                      </Badge>
                      <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">{entry.action}</span>
                    </span>
                    <span className="flex items-center gap-1.5 text-2xs text-fg-subtle">
                      <span className="truncate text-fg-muted">{entry.actor}</span>
                      <span className="opacity-70">·</span>
                      <span className="truncate">{entry.category}</span>
                      {detailsText ? (
                        <>
                          <span className="opacity-70">·</span>
                          <span className="min-w-0 flex-1 truncate font-mono" title={detailsText}>
                            {detailsText}
                          </span>
                        </>
                      ) : null}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Selected Entry Detail Drawer */}
      {selectedEntry ? (
        <section
          data-testid="audit-detail-drawer"
          aria-label="Event detail"
          className="flex max-h-[45%] min-h-0 shrink-0 flex-col border-t border-border bg-surface-base animate-slide-up"
        >
          <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border-subtle px-3">
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg" title={`${selectedEntry.action} (${selectedEntry.id})`}>
              Event Detail: {selectedEntry.action}{" "}
              <span className="font-mono text-2xs font-normal tabular-nums text-fg-subtle">({selectedEntry.id})</span>
            </span>
            <Tooltip content="Close detail">
              <Button variant="ghost" size="icon-sm" aria-label="Close event detail" onClick={() => setSelectedEntry(null)}>
                <X />
              </Button>
            </Tooltip>
          </div>
          <pre className="m-0 min-h-0 flex-1 overflow-auto px-3 py-2 font-mono text-2xs text-fg">
            {JSON.stringify(selectedEntry, null, 2)}
          </pre>
        </section>
      ) : null}
    </div>
  );
};
