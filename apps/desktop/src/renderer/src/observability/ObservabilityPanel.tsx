import React, { useEffect, useState } from "react";
import {
  Activity,
  Bot,
  ChartColumn,
  Check,
  CircleCheck,
  CircleX,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  Flame,
  Gauge,
  Info,
  KeyRound,
  Lightbulb,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Siren,
  TriangleAlert,
  Unplug,
  Waypoints,
  X,
  Zap,
} from "lucide-react";
import type { ObservabilityProviderType, IncidentStatus, IncidentSeverity } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { sentenceCase } from "../lib/format";
import { Badge, type BadgeProps } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import { Input, Label } from "../components/ui/input";
import { EmptyState } from "../components/ui/empty-state";
import { Skeleton, SkeletonRows } from "../components/ui/skeleton";
import { Tooltip } from "../components/ui/tooltip";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "../components/ui/tabs";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { PanelHeader } from "../components/ui/resizable";
import { useObservabilityStore } from "./observabilityStore";
import { IncidentDetailModal } from "./IncidentDetailModal";
import { useTelemetryStore } from "./telemetryStore";
import { TraceWaterfallViewer } from "./TraceWaterfallViewer";
import { PerformanceBenchmarkView } from "../performance/PerformanceBenchmarkView";

type Tone = NonNullable<BadgeProps["tone"]>;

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

const PROVIDERS: ObservabilityProviderType[] = ["sentry", "datadog", "grafana", "pagerduty"];
const STATUS_FILTERS: (IncidentStatus | "all")[] = ["all", "triggered", "acknowledged", "resolved"];

type ObservabilityTab = ReturnType<typeof useObservabilityStore.getState>["activeTab"];

/** Same classes as the branch `<select>` in git/GitPanel.tsx, sized for a form row. Native so E2E `selectOption` keeps working. */
const NATIVE_SELECT_CLASS =
  "h-8 w-full min-w-0 rounded-md border border-border bg-surface-sunken px-2 text-md text-fg transition-ui hover:border-border-strong focus:border-border-focus outline-none disabled:cursor-not-allowed disabled:opacity-50";

/** Compact pill filter used for provider/status chips. */
function FilterChip({
  active,
  className,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { active: boolean }): JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={active}
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1 rounded-pill border px-2 text-xs capitalize transition-ui outline-none focus-visible:shadow-[var(--focus-ring)]",
        active
          ? "border-border-strong bg-surface-selected text-fg"
          : "border-border text-fg-muted hover:border-border-strong hover:bg-surface-hover hover:text-fg",
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
}

/** Stat tile: label in text-label, value in text tokens (never the accent alone). */
function MetricTile({
  label,
  value,
  tone = "neutral",
}: {
  label: string;
  value: React.ReactNode;
  tone?: "neutral" | "danger" | "success";
}): JSX.Element {
  return (
    <div className="flex flex-col gap-0.5 rounded-md border border-border-subtle bg-surface-sunken px-2.5 py-2">
      <span className="text-label">{label}</span>
      <span className={cn("inline-flex items-center gap-1 text-lg font-semibold text-fg tabular-nums", tone === "danger" && "text-danger", tone === "success" && "text-success")}>
        {tone === "danger" ? <TriangleAlert className="size-3.5" aria-label="Attention" /> : null}
        {value}
      </span>
    </div>
  );
}

interface ObservabilityPanelProps {
  workspaceId: string;
}

/**
 * Observability (Section 53 + 65 + 66): incidents from external providers, OpenTelemetry
 * traces/metrics, performance benchmarks, and connected accounts. Lives inside the
 * Integrations side-bar view.
 */
export function ObservabilityPanel({ workspaceId }: ObservabilityPanelProps): JSX.Element {
  const {
    connections,
    incidents,
    activeTab,
    providerFilter,
    statusFilter,
    searchQuery,
    isLoading,
    isConnectModalOpen,
    error,
    successMessage,
    loadConnections,
    connectAccount,
    disconnectAccount,
    testConnection,
    loadIncidents,
    selectIncident,
    importIncidentToTask,
    setActiveTab,
    setProviderFilter,
    setStatusFilter,
    setSearchQuery,
    setConnectModalOpen,
    clearMessages,
  } = useObservabilityStore();

  // Connect Account Form States
  const [connProvider, setConnProvider] = useState<ObservabilityProviderType>("sentry");
  const [connName, setConnName] = useState("Production Sentry");
  const [connToken, setConnToken] = useState("");
  const [connInstanceUrl, setConnInstanceUrl] = useState("");
  const [connOrg, setConnOrg] = useState("");
  const [connProject, setConnProject] = useState("");
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; message?: string | undefined }>>({});

  // Telemetry Store Hooks (Section 65, TASK-OBS-020..027)
  const {
    traces,
    selectedTrace,
    metrics,
    isLoading: isTelemetryLoading,
    error: telemetryError,
    exportNotification,
    fetchTraces,
    fetchMetrics,
    selectTrace,
    setFilter: setTelemetryFilter,
    exportTraces,
    clearMessages: clearTelemetryMessages,
  } = useTelemetryStore();

  const [traceSearch, setTraceSearch] = useState("");
  const [onlyErrors, setOnlyErrors] = useState(false);

  useEffect(() => {
    if (workspaceId) {
      void loadConnections(workspaceId);
      void loadIncidents(workspaceId);
    }
  }, [workspaceId, loadConnections, loadIncidents]);

  useEffect(() => {
    if (activeTab === "traces") {
      void fetchTraces();
    } else if (activeTab === "metrics") {
      void fetchMetrics();
    }
  }, [activeTab, fetchTraces, fetchMetrics]);

  const handleConnectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!connName.trim() || !connToken.trim()) return;

    await connectAccount(workspaceId, {
      provider: connProvider,
      name: connName.trim(),
      token: connToken.trim(),
      ...(connInstanceUrl.trim() ? { instanceUrl: connInstanceUrl.trim() } : {}),
      ...(connOrg.trim() ? { organization: connOrg.trim() } : {}),
      ...(connProject.trim() ? { project: connProject.trim() } : {}),
    });
  };

  const handleTestConnection = async (connId: string) => {
    const result = await testConnection(workspaceId, connId);
    setTestResults((prev) => ({ ...prev, [connId]: result }));
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void loadIncidents(workspaceId);
  };

  const hasDeliveryErrors = (metrics?.delivery.errorCount ?? 0) > 0;
  const hasToolErrors = (metrics?.agent.toolErrorCount ?? 0) > 0;
  const hasCrashes = (metrics?.stability.totalCrashes ?? 0) > 0;
  const hasExceptions = (metrics?.stability.unhandledExceptions ?? 0) > 0;

  return (
    <div data-testid="observability-panel" className="flex h-full min-h-0 flex-col bg-surface-base text-fg">
      {/* Header */}
      <PanelHeader
        title="Observability & Incidents"
        actions={
          <>
            <Tooltip content="Refresh connections and alerts">
              <Button
                variant="ghost"
                size="icon-sm"
                data-testid="btn-refresh-obs"
                aria-label="Refresh"
                disabled={isLoading}
                onClick={() => {
                  void loadConnections(workspaceId);
                  void loadIncidents(workspaceId);
                }}
              >
                <RefreshCw className={cn(isLoading && "animate-spin-slow")} />
              </Button>
            </Tooltip>
            <Button variant="primary" size="xs" data-testid="btn-open-connect-obs" onClick={() => setConnectModalOpen(true)}>
              <Plus /> Connect Provider
            </Button>
          </>
        }
      >
        <Badge tone={incidents.length > 0 ? "warn" : "neutral"}>{incidents.length} alerts</Badge>
      </PanelHeader>

      {/* Messages */}
      {error && (
        <div
          data-testid="obs-error-banner"
          role="alert"
          className="flex items-start gap-2 border-b border-danger/30 bg-danger-bg px-3 py-1.5 text-xs text-danger animate-slide-down"
        >
          <CircleX className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <Button variant="ghost" size="icon-sm" aria-label="Dismiss error" className="-my-1 text-danger hover:text-danger" onClick={clearMessages}>
            <X />
          </Button>
        </div>
      )}

      {successMessage && (
        <div
          data-testid="obs-success-banner"
          role="status"
          className="flex items-start gap-2 border-b border-success/30 bg-success-bg px-3 py-1.5 text-xs text-success animate-slide-down"
        >
          <CircleCheck className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">{successMessage}</span>
          <Button variant="ghost" size="icon-sm" aria-label="Dismiss message" className="-my-1 text-success hover:text-success" onClick={clearMessages}>
            <X />
          </Button>
        </div>
      )}

      <Tabs
        value={activeTab}
        onValueChange={(v) => setActiveTab(v as ObservabilityTab)}
        className="flex min-h-0 flex-1 flex-col"
      >
        {/* Subtab Navigation */}
        <div className="shrink-0 border-b border-border-subtle px-1">
          <TabsList appearance="line" aria-label="Observability sections" className="w-full">
            <TabsTrigger value="incidents" data-testid="obs-tab-incidents">
              <Siren className="size-3.5" aria-hidden="true" />
              Incidents &amp; Alerts ({incidents.length})
            </TabsTrigger>
            <TabsTrigger value="traces" data-testid="obs-tab-traces">
              <Waypoints className="size-3.5" aria-hidden="true" />
              Distributed Traces ({traces.length})
            </TabsTrigger>
            <TabsTrigger value="metrics" data-testid="obs-tab-metrics">
              <ChartColumn className="size-3.5" aria-hidden="true" />
              Runtime Metrics
            </TabsTrigger>
            <TabsTrigger value="performance" data-testid="obs-tab-performance">
              <Gauge className="size-3.5" aria-hidden="true" />
              Performance &amp; Benchmarks
            </TabsTrigger>
            <TabsTrigger value="accounts" data-testid="obs-tab-accounts">
              <KeyRound className="size-3.5" aria-hidden="true" />
              Connected Accounts ({connections.length})
            </TabsTrigger>
          </TabsList>
        </div>

        {/* Subtab 1: Incidents & Alerts */}
        <TabsContent value="incidents" className="flex min-h-0 flex-1 flex-col">
          {/* Filter Bar */}
          <div className="flex flex-col gap-1.5 border-b border-border-subtle px-3 py-2">
            <div className="flex flex-wrap gap-1 pb-0.5" role="group" aria-label="Filter by provider">
              <FilterChip
                data-testid="obs-filter-provider-all"
                active={providerFilter === "all"}
                onClick={() => {
                  setProviderFilter("all");
                  setTimeout(() => void loadIncidents(workspaceId), 0);
                }}
              >
                All Providers
              </FilterChip>
              {PROVIDERS.map((p) => (
                <FilterChip
                  key={p}
                  data-testid={`obs-filter-provider-${p}`}
                  active={providerFilter === p}
                  onClick={() => {
                    setProviderFilter(p);
                    setTimeout(() => void loadIncidents(workspaceId), 0);
                  }}
                >
                  {p}
                </FilterChip>
              ))}
            </div>

            <form onSubmit={handleSearchSubmit} className="flex items-center gap-1.5" role="search">
              <Input
                type="text"
                size="sm"
                leading={<Search />}
                placeholder="Filter alerts by keyword, service..."
                aria-label="Filter alerts"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                data-testid="obs-search-input"
              />
              <Button type="submit" variant="secondary" size="sm" data-testid="obs-search-submit" disabled={isLoading}>
                Search
              </Button>
            </form>

            <div className="flex flex-wrap gap-1 pb-0.5" role="group" aria-label="Filter by status">
              {STATUS_FILTERS.map((st) => (
                <FilterChip
                  key={st}
                  data-testid={`obs-filter-status-${st}`}
                  active={statusFilter === st}
                  onClick={() => {
                    setStatusFilter(st);
                    setTimeout(() => void loadIncidents(workspaceId), 0);
                  }}
                >
                  {st}
                </FilterChip>
              ))}
            </div>
          </div>

          {/* Incidents List */}
          <div className="min-h-0 flex-1 overflow-auto">
            {isLoading && (
              <div className="flex flex-col">
                <p className="px-3 pt-2 text-xs text-fg-subtle" role="status">
                  Loading observability alerts…
                </p>
                <SkeletonRows rows={5} />
              </div>
            )}

            {!isLoading && incidents.length === 0 && (
              <EmptyState
                icon={<ShieldCheck />}
                title="No incidents or alerts found."
                description='Connect an observability provider under "Connected Accounts" to ingest live alerts.'
                action={
                  <Button variant="secondary" size="sm" onClick={() => setActiveTab("accounts")}>
                    <KeyRound /> Connected Accounts
                  </Button>
                }
              />
            )}

            {!isLoading && incidents.length > 0 && (
              <ul className="flex flex-col" aria-label="Incidents">
                {incidents.map((inc) => {
                  const sev = SEVERITY_THEMES[inc.severity] || SEVERITY_THEMES.medium;
                  const stat = STATUS_THEMES[inc.status] || STATUS_THEMES.triggered;
                  const SeverityIcon = sev.icon;
                  const StatusIcon = stat.icon;

                  return (
                    <li
                      key={inc.incidentId}
                      data-testid={`obs-incident-${inc.incidentId}`}
                      className="flex flex-col gap-1.5 border-b border-border-subtle px-3 py-2 transition-ui hover:bg-surface-hover"
                    >
                      <div className="flex flex-wrap items-center gap-1">
                        <Badge tone="outline">{inc.provider}</Badge>
                        <Badge tone={sev.tone}>
                          <SeverityIcon aria-hidden="true" />
                          {sentenceCase(inc.severity)}
                        </Badge>
                        <Badge tone={stat.tone}>
                          <StatusIcon aria-hidden="true" />
                          {sentenceCase(inc.status)}
                        </Badge>
                      </div>

                      <strong className="break-words text-md font-semibold text-fg">{inc.title}</strong>
                      {inc.summary ? <p className="m-0 line-clamp-2 text-xs text-fg-muted">{inc.summary}</p> : null}

                      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-2xs text-fg-subtle">
                        <span>
                          Service: <strong className="font-medium text-fg-muted">{inc.serviceName || "general"}</strong>
                        </span>
                        <span>Env: {inc.environment || "production"}</span>
                        <span className="tabular-nums">Events: {inc.eventCount ?? 1}</span>
                        <span className="tabular-nums">Last Seen: {new Date(inc.lastSeenAt).toLocaleTimeString()}</span>
                        {inc.importedTaskId && (
                          <span className="inline-flex items-center gap-1 text-success">
                            <Check className="size-3" aria-hidden="true" />
                            Task: <span className="font-mono">{inc.importedTaskId}</span>
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1 pt-0.5">
                        <Button
                          variant="secondary"
                          size="xs"
                          data-testid={`btn-view-incident-${inc.incidentId}`}
                          onClick={() => void selectIncident(workspaceId, inc.incidentId)}
                        >
                          <Search /> Inspect &amp; Stack Trace
                        </Button>

                        {!inc.importedTaskId && (
                          <Button
                            variant="ghost"
                            size="xs"
                            className="text-agent hover:text-agent"
                            data-testid={`btn-quick-import-${inc.incidentId}`}
                            onClick={() => void importIncidentToTask(workspaceId, inc.incidentId)}
                          >
                            <Bot /> Triage with Agent
                          </Button>
                        )}

                        {inc.externalUrl && (
                          <Button variant="link" size="xs" className="ml-auto" asChild>
                            <a href={inc.externalUrl} target="_blank" rel="noreferrer">
                              Cloud View <ExternalLink aria-hidden="true" />
                            </a>
                          </Button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </TabsContent>

        {/* Subtab 2: Connected Accounts */}
        <TabsContent value="accounts" className="flex min-h-0 flex-1 flex-col overflow-auto">
          {connections.length === 0 && (
            <EmptyState
              icon={<PlugZap />}
              title="No observability accounts connected yet."
              description="Connect a provider to ingest incidents, alerts, and stack traces into this workspace."
              action={
                <Button variant="primary" size="sm" onClick={() => setConnectModalOpen(true)}>
                  <Plus /> Connect Sentry / Datadog / Grafana / PagerDuty
                </Button>
              }
            />
          )}

          {connections.length > 0 && (
            <ul className="flex flex-col" aria-label="Connected accounts">
              {connections.map((conn) => {
                const testResult = testResults[conn.connectionId];

                return (
                  <li
                    key={conn.connectionId}
                    data-testid={`obs-conn-${conn.connectionId}`}
                    className="flex flex-col gap-1.5 border-b border-border-subtle px-3 py-2 transition-ui hover:bg-surface-hover"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone="outline">{conn.provider}</Badge>
                      <strong className="truncate text-md font-semibold text-fg">{conn.name}</strong>
                      <Badge tone="success">
                        <Check aria-hidden="true" />
                        connected
                      </Badge>
                    </div>

                    <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-2xs text-fg-subtle">
                      {conn.instanceUrl && <span className="break-all font-mono">URL: {conn.instanceUrl}</span>}
                      {conn.organization && <span>Org: {conn.organization}</span>}
                      {conn.project && <span>Project: {conn.project}</span>}
                      {conn.lastSyncedAt && <span className="tabular-nums">Synced: {new Date(conn.lastSyncedAt).toLocaleTimeString()}</span>}
                    </div>

                    {testResult && (
                      <div
                        role="status"
                        className={cn("inline-flex items-center gap-1 text-xs animate-fade-in", testResult.ok ? "text-success" : "text-danger")}
                        data-testid={`test-result-${conn.connectionId}`}
                      >
                        {testResult.ok ? <CircleCheck className="size-3.5 shrink-0" aria-hidden="true" /> : <CircleX className="size-3.5 shrink-0" aria-hidden="true" />}
                        <span>{testResult.message || (testResult.ok ? "Connection valid" : "Failed")}</span>
                      </div>
                    )}

                    <div className="flex items-center gap-1 pt-0.5">
                      <Button
                        variant="secondary"
                        size="xs"
                        data-testid={`btn-test-conn-${conn.connectionId}`}
                        onClick={() => void handleTestConnection(conn.connectionId)}
                      >
                        <Activity /> Test Connection
                      </Button>

                      <Button
                        variant="danger"
                        size="xs"
                        className="ml-auto"
                        data-testid={`btn-disconnect-${conn.connectionId}`}
                        onClick={() => void disconnectAccount(workspaceId, conn.connectionId)}
                      >
                        <Unplug /> Disconnect
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </TabsContent>

        {/* Subtab 3: Distributed Traces (Section 65, TASK-OBS-020..024) */}
        <TabsContent value="traces" className="flex min-h-0 flex-1 flex-col">
          <div data-testid="telemetry-traces-view" className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {/* Notification banner */}
            {exportNotification && (
              <div
                role="status"
                className="flex items-start gap-2 border-b border-info/30 bg-info-bg px-3 py-1.5 text-xs text-info animate-slide-down"
              >
                <Download className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 break-words">{exportNotification}</span>
                <Button variant="ghost" size="icon-sm" aria-label="Dismiss notification" className="-my-1 text-info hover:text-info" onClick={clearTelemetryMessages}>
                  <X />
                </Button>
              </div>
            )}

            {/* Trace Toolbar */}
            <div className="flex flex-col gap-1.5 border-b border-border-subtle px-3 py-2">
              <div className="flex items-center gap-2">
                <Input
                  type="text"
                  size="sm"
                  leading={<Search />}
                  data-testid="telemetry-trace-search"
                  aria-label="Search traces"
                  value={traceSearch}
                  onChange={(e) => {
                    setTraceSearch(e.target.value);
                    setTelemetryFilter({ query: e.target.value });
                  }}
                  placeholder="Search trace ID, root span, or span name..."
                />
                <label className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap text-xs text-fg-muted">
                  <Checkbox
                    data-testid="telemetry-errors-filter"
                    checked={onlyErrors}
                    onCheckedChange={(checked) => {
                      const next = checked === true;
                      setOnlyErrors(next);
                      setTelemetryFilter({ hasErrors: next ? true : undefined });
                      void fetchTraces();
                    }}
                  />
                  Errors Only
                </label>
              </div>

              <div className="flex items-center gap-1">
                <Button variant="ghost" size="xs" data-testid="telemetry-refresh-traces-btn" disabled={isTelemetryLoading} onClick={() => void fetchTraces()}>
                  <RefreshCw className={cn(isTelemetryLoading && "animate-spin-slow")} /> Refresh
                </Button>
                <Button variant="secondary" size="xs" className="ml-auto" data-testid="telemetry-export-json-btn" disabled={traces.length === 0} onClick={() => void exportTraces("json")}>
                  <Download /> Export JSON
                </Button>
                <Button variant="secondary" size="xs" data-testid="telemetry-export-otlp-btn" disabled={traces.length === 0} onClick={() => void exportTraces("otlp")}>
                  <Download /> Export OTLP
                </Button>
              </div>
            </div>

            {/* Main Traces Content: table on top, waterfall drawer below */}
            <div className="flex min-h-0 flex-1 flex-col">
              <div className={cn("min-h-0 overflow-auto", selectedTrace ? "flex-[1_1_40%] border-b border-border-subtle" : "flex-1")}>
                {isTelemetryLoading ? (
                  <div className="flex flex-col">
                    <p className="px-3 pt-2 text-xs text-fg-subtle" role="status">
                      Loading traces…
                    </p>
                    <SkeletonRows rows={6} />
                  </div>
                ) : telemetryError && traces.length === 0 ? (
                  <EmptyState
                    tone="danger"
                    icon={<TriangleAlert />}
                    title="Failed to load traces"
                    description={telemetryError}
                    action={
                      <Button variant="secondary" size="sm" onClick={() => void fetchTraces()}>
                        <RefreshCw /> Retry
                      </Button>
                    }
                  />
                ) : traces.length === 0 ? (
                  <EmptyState
                    icon={<Waypoints />}
                    title="No distributed traces recorded"
                    description="Agent runs, verification runs and other traced operations will appear here."
                    action={
                      <Button variant="secondary" size="sm" onClick={() => void fetchTraces()}>
                        <RefreshCw /> Refresh
                      </Button>
                    }
                  />
                ) : (
                  <table data-testid="telemetry-traces-table" className="w-full border-collapse text-left text-xs">
                    <thead className="sticky top-0 z-10 bg-surface-raised">
                      <tr className="border-b border-border-subtle">
                        <th scope="col" className="px-3 py-1.5 text-label font-semibold">Time</th>
                        <th scope="col" className="px-2 py-1.5 text-label font-semibold">Root span</th>
                        <th scope="col" className="px-2 py-1.5 text-label font-semibold">Trace ID</th>
                        <th scope="col" className="px-2 py-1.5 text-label font-semibold">Duration</th>
                        <th scope="col" className="px-2 py-1.5 text-label font-semibold">Spans</th>
                        <th scope="col" className="px-3 py-1.5 text-label font-semibold">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {traces.map((t) => {
                        const isSelected = selectedTrace?.traceId === t.traceId;
                        return (
                          <tr
                            key={t.traceId}
                            data-testid={`telemetry-trace-row-${t.traceId}`}
                            aria-selected={isSelected}
                            tabIndex={0}
                            onClick={() => void selectTrace(isSelected ? null : t.traceId)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                void selectTrace(isSelected ? null : t.traceId);
                              }
                            }}
                            className={cn(
                              "h-7 cursor-pointer border-b border-border-subtle transition-ui outline-none focus-visible:shadow-[inset_var(--focus-ring)]",
                              isSelected ? "bg-surface-selected" : "hover:bg-surface-hover",
                            )}
                          >
                            <td className="whitespace-nowrap px-3 py-1 text-fg-subtle tabular-nums">{new Date(t.startTime).toLocaleTimeString()}</td>
                            <td className="max-w-[200px] truncate px-2 py-1 font-mono font-semibold text-fg" title={t.rootSpanName}>
                              {t.rootSpanName}
                            </td>
                            <td className="whitespace-nowrap px-2 py-1 font-mono text-2xs text-fg-subtle" title={t.traceId}>
                              {t.traceId.slice(0, 8)}…{t.traceId.slice(-6)}
                            </td>
                            <td className="whitespace-nowrap px-2 py-1 font-mono text-fg tabular-nums">{t.durationMs}ms</td>
                            <td className="px-2 py-1 text-fg-muted tabular-nums">{t.spanCount}</td>
                            <td className="px-3 py-1">
                              <Badge tone={t.hasErrors ? "danger" : "success"}>
                                {t.hasErrors ? <TriangleAlert aria-hidden="true" /> : <Check aria-hidden="true" />}
                                {t.hasErrors ? "Error" : "OK"}
                              </Badge>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>

              {/* Waterfall Drawer */}
              {selectedTrace && (
                <div className="min-h-0 flex-[1_1_60%] animate-slide-up">
                  <TraceWaterfallViewer trace={selectedTrace} onClose={() => void selectTrace(null)} />
                </div>
              )}
            </div>
          </div>
        </TabsContent>

        {/* Subtab 4: Runtime Metrics (Section 65, TASK-OBS-025..027) */}
        <TabsContent value="metrics" className="flex min-h-0 flex-1 flex-col overflow-auto">
          <div data-testid="telemetry-metrics-view" className="flex flex-col gap-3 px-3 py-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="m-0 truncate text-md font-semibold text-fg">OpenTelemetry Runtime &amp; Delivery Metrics</h3>
              <Button variant="secondary" size="xs" data-testid="telemetry-refresh-metrics-btn" disabled={isTelemetryLoading} onClick={() => void fetchMetrics()}>
                <RefreshCw className={cn(isTelemetryLoading && "animate-spin-slow")} /> Refresh Metrics
              </Button>
            </div>

            {telemetryError && !metrics ? (
              <EmptyState
                compact
                tone="danger"
                icon={<TriangleAlert />}
                title="Failed to load metrics"
                description={telemetryError}
                action={
                  <Button variant="secondary" size="sm" onClick={() => void fetchMetrics()}>
                    <RefreshCw /> Retry
                  </Button>
                }
              />
            ) : null}

            {isTelemetryLoading && !metrics ? (
              <div className="grid grid-cols-2 gap-2" role="status" aria-label="Loading metrics">
                {Array.from({ length: 6 }).map((_, i) => (
                  <Skeleton key={i} className="h-12" />
                ))}
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-3 lg:grid-cols-[repeat(auto-fit,minmax(280px,1fr))]">
              {/* Card 1: Realtime Delivery Metrics (TASK-OBS-025) */}
              <section data-testid="metrics-card-delivery" className="flex flex-col gap-2 rounded-md border border-border-subtle bg-surface-raised p-3">
                <h4 className="m-0 flex items-center gap-1.5 text-sm font-semibold text-fg">
                  <Zap className="size-3.5 text-live" aria-hidden="true" />
                  Realtime delivery
                </h4>
                <div className="grid grid-cols-2 gap-2">
                  <MetricTile label="Average Latency" value={`${metrics?.delivery.avgLatencyMs ?? 0} ms`} />
                  <MetricTile label="P95 Latency" value={`${metrics?.delivery.p95LatencyMs ?? 0} ms`} />
                  <MetricTile label="Messages Delivered" value={metrics?.delivery.messageCount ?? 0} />
                  <MetricTile label="Delivery Errors" value={metrics?.delivery.errorCount ?? 0} tone={hasDeliveryErrors ? "danger" : "neutral"} />
                  <MetricTile label="WebSocket RTT" value={`${metrics?.delivery.wsRttMs ?? 0} ms`} />
                  <MetricTile label="Queue Depth" value={metrics?.delivery.queueDepth ?? 0} />
                </div>
              </section>

              {/* Card 2: Agent Execution Metrics (TASK-OBS-026) */}
              <section data-testid="metrics-card-agent" className="flex flex-col gap-2 rounded-md border border-border-subtle bg-surface-raised p-3">
                <h4 className="m-0 flex items-center gap-1.5 text-sm font-semibold text-fg">
                  <Bot className="size-3.5 text-agent" aria-hidden="true" />
                  Agent execution
                </h4>
                <div className="grid grid-cols-2 gap-2">
                  <MetricTile label="Active Runs" value={metrics?.agent.activeRuns ?? 0} />
                  <MetricTile label="Total Tokens" value={metrics?.agent.totalTokens ?? 0} />
                  <MetricTile label="Prompt Tokens" value={metrics?.agent.promptTokens ?? 0} />
                  <MetricTile label="Completion Tokens" value={metrics?.agent.completionTokens ?? 0} />
                  <MetricTile label="Total Steps" value={metrics?.agent.totalSteps ?? 0} />
                  <MetricTile label="Avg Step Duration" value={`${metrics?.agent.avgStepDurationMs ?? 0} ms`} />
                  <MetricTile label="Tool Calls" value={metrics?.agent.toolCallsCount ?? 0} />
                  <MetricTile label="Tool Errors" value={metrics?.agent.toolErrorCount ?? 0} tone={hasToolErrors ? "danger" : "neutral"} />
                </div>
              </section>

              {/* Card 3: Desktop Stability Metrics (TASK-OBS-027) */}
              <section data-testid="metrics-card-stability" className="flex flex-col gap-2 rounded-md border border-border-subtle bg-surface-raised p-3">
                <h4 className="m-0 flex items-center gap-1.5 text-sm font-semibold text-fg">
                  <Cpu className="size-3.5 text-success" aria-hidden="true" />
                  Desktop stability &amp; health
                </h4>
                <div className="grid grid-cols-2 gap-2">
                  <MetricTile label="Total Crashes" value={metrics?.stability.totalCrashes ?? 0} tone={hasCrashes ? "danger" : "neutral"} />
                  <MetricTile label="Unhandled Exceptions" value={metrics?.stability.unhandledExceptions ?? 0} tone={hasExceptions ? "danger" : "neutral"} />
                  <MetricTile label="Session Uptime" value={`${metrics?.stability.activeSessionUptimeSec ?? 0}s`} />
                  <MetricTile label="Memory Heap Used" value={`${metrics?.stability.memoryUsageMb ?? 0} MB`} />
                </div>
              </section>
            </div>
          </div>
        </TabsContent>

        {/* Subtab 5: Performance Benchmarks & Soak Suite (Section 66, TASK-PERF-001..009) */}
        <TabsContent value="performance" className="flex min-h-0 flex-1 flex-col overflow-auto">
          <PerformanceBenchmarkView />
        </TabsContent>
      </Tabs>

      {/* Connect Account Modal */}
      <Dialog open={isConnectModalOpen} onOpenChange={setConnectModalOpen}>
        <DialogContent size="sm" data-testid="obs-connect-modal" aria-describedby="obs-connect-desc">
          <form onSubmit={handleConnectSubmit} className="flex min-h-0 flex-1 flex-col">
            <DialogHeader>
              <DialogTitle>Connect Observability Provider</DialogTitle>
              <DialogDescription id="obs-connect-desc">
                Credentials are stored locally in the OS keychain and only used to fetch incidents for this workspace.
              </DialogDescription>
            </DialogHeader>

            <DialogBody className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <Label htmlFor="obs-connect-provider">Provider</Label>
                <select
                  id="obs-connect-provider"
                  data-testid="obs-connect-provider-select"
                  className={NATIVE_SELECT_CLASS}
                  value={connProvider}
                  disabled={isLoading}
                  onChange={(e) => {
                    const p = e.target.value as ObservabilityProviderType;
                    setConnProvider(p);
                    setConnName(`Production ${p.charAt(0).toUpperCase() + p.slice(1)}`);
                  }}
                >
                  <option value="sentry">Sentry</option>
                  <option value="datadog">Datadog</option>
                  <option value="grafana">Grafana</option>
                  <option value="pagerduty">PagerDuty</option>
                </select>
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor="obs-connect-name">Account Name</Label>
                <Input
                  id="obs-connect-name"
                  type="text"
                  data-testid="obs-connect-name-input"
                  required
                  disabled={isLoading}
                  value={connName}
                  onChange={(e) => setConnName(e.target.value)}
                />
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor="obs-connect-token">API Token / Key</Label>
                <Input
                  id="obs-connect-token"
                  type="password"
                  data-testid="obs-connect-token-input"
                  required
                  disabled={isLoading}
                  autoComplete="off"
                  placeholder="Bearer token, API key, or service account token"
                  value={connToken}
                  onChange={(e) => setConnToken(e.target.value)}
                />
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor="obs-connect-instance-url">Instance URL (Optional)</Label>
                <Input
                  id="obs-connect-instance-url"
                  type="text"
                  data-testid="obs-connect-instance-url-input"
                  disabled={isLoading}
                  placeholder={
                    connProvider === "grafana"
                      ? "http://localhost:3000"
                      : connProvider === "sentry"
                        ? "https://sentry.io"
                        : "https://api.datadoghq.com"
                  }
                  value={connInstanceUrl}
                  onChange={(e) => setConnInstanceUrl(e.target.value)}
                />
              </div>

              {connProvider === "sentry" && (
                <>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="obs-connect-org">Organization Slug</Label>
                    <Input
                      id="obs-connect-org"
                      type="text"
                      data-testid="obs-connect-org-input"
                      disabled={isLoading}
                      placeholder="e.g. conflux-org"
                      value={connOrg}
                      onChange={(e) => setConnOrg(e.target.value)}
                    />
                  </div>

                  <div className="flex flex-col gap-1">
                    <Label htmlFor="obs-connect-project">Project Slug</Label>
                    <Input
                      id="obs-connect-project"
                      type="text"
                      data-testid="obs-connect-project-input"
                      disabled={isLoading}
                      placeholder="e.g. backend-api"
                      value={connProject}
                      onChange={(e) => setConnProject(e.target.value)}
                    />
                  </div>
                </>
              )}
            </DialogBody>

            <DialogFooter>
              <Button type="button" variant="ghost" size="sm" data-testid="obs-connect-cancel-btn" disabled={isLoading} onClick={() => setConnectModalOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" size="sm" data-testid="obs-connect-submit-btn" disabled={isLoading} loading={isLoading}>
                {isLoading ? null : <PlugZap />}
                {isLoading ? "Connecting…" : "Connect Account"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Incident Detail Modal */}
      <IncidentDetailModal workspaceId={workspaceId} />
    </div>
  );
}
