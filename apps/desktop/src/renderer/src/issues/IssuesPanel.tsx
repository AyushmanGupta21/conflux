import React, { useEffect, useState, useMemo } from "react";
import {
  Check,
  CircleX,
  ExternalLink,
  Inbox,
  KeyRound,
  ListTodo,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type { IssuePriority, IssueProviderType, IssueStatus, IssueAuthType } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Badge, type BadgeProps } from "../components/ui/badge";
import { Input, Label } from "../components/ui/input";
import { EmptyState } from "../components/ui/empty-state";
import { SkeletonRows } from "../components/ui/skeleton";
import { PanelHeader } from "../components/ui/resizable";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { useIssueStore } from "./issueStore";
import { sentenceCase } from "../lib/format";

interface IssuesPanelProps {
  workspaceId: string;
}

type Tone = NonNullable<BadgeProps["tone"]>;

const STATUS_OPTIONS: { id: IssueStatus; label: string; tone: Tone }[] = [
  { id: "backlog", label: "Backlog", tone: "neutral" },
  { id: "todo", label: "To Do", tone: "info" },
  { id: "in_progress", label: "In Progress", tone: "live" },
  { id: "in_review", label: "In Review", tone: "agent" },
  { id: "done", label: "Done", tone: "success" },
  { id: "cancelled", label: "Cancelled", tone: "danger" },
];

const PRIORITY_TONE: Record<IssuePriority, Tone> = {
  highest: "danger",
  high: "warn",
  medium: "info",
  low: "success",
  lowest: "neutral",
};

const PROVIDER_TONE: Record<string, Tone> = {
  jira: "info",
  linear: "agent",
  github: "neutral",
};

/** Explicit class maps (Tailwind scans source for complete class names). */
const TONE_DOT_CLASS: Record<Tone, string> = {
  neutral: "bg-neutral",
  live: "bg-live",
  info: "bg-info",
  agent: "bg-agent",
  warn: "bg-warn",
  danger: "bg-danger",
  success: "bg-success",
  outline: "bg-neutral",
};

const TONE_TEXT_CLASS: Record<Tone, string> = {
  neutral: "text-fg",
  live: "text-live",
  info: "text-info",
  agent: "text-agent",
  warn: "text-warn",
  danger: "text-danger",
  success: "text-success",
  outline: "text-fg",
};

/** Native select styled like git/GitPanel.tsx branch select (E2E drives these with selectOption). */
const NATIVE_SELECT_CLASS =
  "h-7 min-w-0 rounded-sm border border-border bg-surface-sunken px-1.5 text-sm text-fg transition-ui hover:border-border-strong focus:border-border-focus outline-none disabled:cursor-not-allowed disabled:opacity-50";

const FILTER_PILL_CLASS =
  "inline-flex h-6 shrink-0 items-center gap-1 rounded-pill border px-2 text-xs transition-ui outline-none focus-visible:shadow-[var(--focus-ring)]";

export function IssuesPanel({ workspaceId }: IssuesPanelProps): JSX.Element {
  const {
    connections,
    selectedConnectionId,
    projects,
    searchResults,
    tasks,
    taskFilterStatus,
    isLoading,
    isSearching,
    syncingTaskId,
    error,
    successMessage,
    isConnectModalOpen,
    loadConnections,
    selectConnection,
    connect,
    disconnect,
    testConnection,
    searchIssues,
    loadTasks,
    importTask,
    updateTask,
    syncStatus,
    setTaskFilterStatus,
    setConnectModalOpen,
    clearMessages,
  } = useIssueStore();

  const [activeTab, setActiveTab] = useState<"tasks" | "browse" | "accounts">("tasks");

  // Search filter states
  const [browseProjectKey, setBrowseProjectKey] = useState("");
  const [browseQuery, setBrowseQuery] = useState("");
  const [browseStatus, setBrowseStatus] = useState("");

  // Connect modal form state
  const [connectProvider, setConnectProvider] = useState<IssueProviderType>("jira");
  const [connectName, setConnectName] = useState("");
  const [connectUrl, setConnectUrl] = useState("");
  const [connectAuthType, setConnectAuthType] = useState<IssueAuthType>("api_token");
  const [connectToken, setConnectToken] = useState("");
  const [connectEmail, setConnectEmail] = useState("");
  const [connectionTestResult, setConnectionTestResult] = useState<{ id: string; ok: boolean; message?: string | undefined } | null>(null);

  useEffect(() => {
    void loadConnections();
  }, [loadConnections]);

  useEffect(() => {
    if (workspaceId) {
      void loadTasks(workspaceId, taskFilterStatus === "all" ? undefined : taskFilterStatus);
    }
  }, [workspaceId, taskFilterStatus, loadTasks]);

  const filteredTasks = useMemo(() => {
    if (taskFilterStatus === "all") return tasks;
    return tasks.filter((t) => t.status === taskFilterStatus);
  }, [tasks, taskFilterStatus]);

  const activeConnection = useMemo(() => {
    return connections.find((c) => c.id === selectedConnectionId) ?? connections[0] ?? null;
  }, [connections, selectedConnectionId]);

  const handleConnectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!connectName.trim() || !connectToken.trim() || !connectUrl.trim()) return;

    const ok = await connect({
      provider: connectProvider,
      name: connectName.trim(),
      baseUrl: connectUrl.trim(),
      authType: connectAuthType,
      token: connectToken.trim(),
      ...(connectEmail.trim() ? { emailOrUsername: connectEmail.trim() } : {}),
    });

    if (ok) {
      setConnectName("");
      setConnectUrl("");
      setConnectToken("");
      setConnectEmail("");
    }
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeConnection) return;
    void searchIssues(
      activeConnection.id,
      browseProjectKey.trim() ? browseProjectKey.trim() : undefined,
      browseQuery.trim() ? browseQuery.trim() : undefined,
      browseStatus.trim() ? browseStatus.trim() : undefined,
    );
  };

  const handleImport = async (externalIssueId: string) => {
    if (!activeConnection || !workspaceId) return;
    await importTask({
      workspaceId,
      connectionId: activeConnection.id,
      externalIssueId,
      syncDirection: "bidirectional",
    });
  };

  const handleSyncAll = async () => {
    if (!workspaceId) return;
    await syncStatus(workspaceId);
  };

  const handleTestConnection = async (connId: string) => {
    setConnectionTestResult(null);
    const res = await testConnection(connId);
    setConnectionTestResult({ id: connId, ...res });
  };

  const isSyncingAll = syncingTaskId === "all";

  return (
    <div data-testid="issues-panel" className="flex h-full min-h-0 flex-col bg-surface-raised text-fg">
      {/* Header */}
      <PanelHeader
        title="Issue Tracker"
        actions={
          <>
            {tasks.length > 0 && (
              <Button
                variant="ghost"
                size="sm"
                onClick={handleSyncAll}
                data-testid="btn-sync-all"
                disabled={isSyncingAll}
                loading={isSyncingAll}
              >
                {isSyncingAll ? null : <RefreshCw />} Sync All
              </Button>
            )}
            <Button variant="primary" size="sm" onClick={() => setConnectModalOpen(true)} data-testid="btn-connect-account">
              <Plus /> Connect Provider
            </Button>
          </>
        }
      >
        {activeConnection ? (
          <Badge
            tone={PROVIDER_TONE[activeConnection.provider] ?? "neutral"}
            className="max-w-[220px] truncate normal-case tracking-normal"
            data-testid="active-provider-badge"
          >
            {activeConnection.provider}: {activeConnection.name}
          </Badge>
        ) : null}
      </PanelHeader>

      {/* Messages */}
      {error && (
        <div
          role="alert"
          className="flex items-center gap-2 border-b border-danger/30 bg-danger-bg px-3 py-1.5 text-xs text-danger animate-slide-down"
          data-testid="issue-error-banner"
        >
          <CircleX className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{error}</span>
          <Button variant="ghost" size="icon-sm" className="text-danger hover:text-danger" onClick={clearMessages} aria-label="Dismiss error">
            <X />
          </Button>
        </div>
      )}

      {successMessage && (
        <div
          role="status"
          className="flex items-center gap-2 border-b border-success/30 bg-success-bg px-3 py-1.5 text-xs text-success animate-slide-down"
          data-testid="issue-success-banner"
        >
          <Check className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{successMessage}</span>
          <Button variant="ghost" size="icon-sm" className="text-success hover:text-success" onClick={clearMessages} aria-label="Dismiss message">
            <X />
          </Button>
        </div>
      )}

      {/* Subtabs */}
      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as "tasks" | "browse" | "accounts")} className="shrink-0">
        <TabsList appearance="line" className="w-full border-b border-border-subtle px-1" aria-label="Issue tracker sections">
          <TabsTrigger value="tasks" data-testid="subtab-tasks">
            <ListTodo aria-hidden="true" className="size-3.5" />
            Tasks ({tasks.length})
          </TabsTrigger>
          <TabsTrigger value="browse" data-testid="subtab-browse">
            <Search aria-hidden="true" className="size-3.5" />
            Browse Remote Issues
          </TabsTrigger>
          <TabsTrigger value="accounts" data-testid="subtab-accounts">
            <KeyRound aria-hidden="true" className="size-3.5" />
            Accounts ({connections.length})
          </TabsTrigger>
        </TabsList>
      </Tabs>

      <div className="min-h-0 flex-1 overflow-auto">
        {/* TAB 1: Tasks */}
        {activeTab === "tasks" && (
          <div className="flex flex-col">
            {/* Status Filter Pills */}
            <div className="flex flex-wrap gap-1 border-b border-border-subtle px-3 py-1.5" role="group" aria-label="Filter tasks by status">
              <button
                type="button"
                aria-pressed={taskFilterStatus === "all"}
                onClick={() => setTaskFilterStatus("all")}
                className={cn(
                  FILTER_PILL_CLASS,
                  taskFilterStatus === "all"
                    ? "border-border-strong bg-surface-selected text-fg"
                    : "border-border text-fg-muted hover:bg-surface-hover hover:text-fg",
                )}
              >
                All ({tasks.length})
              </button>
              {STATUS_OPTIONS.map((st) => {
                const count = tasks.filter((t) => t.status === st.id).length;
                const isActive = taskFilterStatus === st.id;
                return (
                  <button
                    key={st.id}
                    type="button"
                    aria-pressed={isActive}
                    onClick={() => setTaskFilterStatus(st.id)}
                    className={cn(
                      FILTER_PILL_CLASS,
                      isActive
                        ? "border-border-strong bg-surface-selected text-fg"
                        : "border-border text-fg-muted hover:bg-surface-hover hover:text-fg",
                    )}
                  >
                    <span className={cn("size-1.5 rounded-pill", TONE_DOT_CLASS[st.tone])} aria-hidden="true" />
                    {st.label} ({count})
                  </button>
                );
              })}
            </div>

            {isLoading && filteredTasks.length === 0 && <SkeletonRows rows={5} />}

            {!isLoading && filteredTasks.length === 0 && !activeConnection && (
              <EmptyState
                compact
                icon={<Inbox />}
                title="No provider connected"
                description="Connect Jira or Linear to import issues and keep their status in sync."
                action={
                  <Button variant="secondary" size="sm" onClick={() => setConnectModalOpen(true)}>
                    <Plus /> Connect Provider
                  </Button>
                }
              />
            )}

            {!isLoading && filteredTasks.length === 0 && activeConnection && (
              <EmptyState
                compact
                icon={<Inbox />}
                title="No tasks found"
                description="Import issues from your tracker to work on them here."
                action={
                  <Button variant="secondary" size="sm" onClick={() => setActiveTab("browse")}>
                    <Search /> Browse Remote Issues
                  </Button>
                }
              />
            )}

            {filteredTasks.length > 0 && (
              <ul aria-label="Tasks" aria-busy={isLoading || undefined}>
                {filteredTasks.map((task) => {
                  const priorityTone = PRIORITY_TONE[task.priority] ?? PRIORITY_TONE.medium;
                  const statusCfg = STATUS_OPTIONS.find((s) => s.id === task.status);
                  const isSyncing = syncingTaskId === task.taskId || syncingTaskId === "all";

                  return (
                    <li
                      key={task.taskId}
                      data-testid={`task-item-${task.taskId}`}
                      className={cn(
                        "flex flex-col gap-1.5 border-b border-border-subtle px-3 py-2 transition-ui hover:bg-surface-hover",
                        isSyncing && "opacity-70",
                      )}
                      aria-busy={isSyncing || undefined}
                    >
                      <div className="flex items-start gap-2">
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {task.externalLink && (
                              <span className="rounded-sm bg-info-bg px-1 font-mono text-2xs font-semibold text-info">
                                {task.externalLink.externalIssueKey}
                              </span>
                            )}
                            <Badge tone={priorityTone}>{sentenceCase(task.priority)}</Badge>
                            <span className="truncate text-md font-medium text-fg">{task.title}</span>
                          </div>
                          {task.description && <p className="line-clamp-2 text-sm leading-snug text-fg-muted">{task.description}</p>}
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          <select
                            data-testid={`task-status-select-${task.taskId}`}
                            aria-label="Task status"
                            value={task.status}
                            disabled={isSyncing}
                            onChange={(e) =>
                              void updateTask({
                                workspaceId,
                                taskId: task.taskId,
                                status: e.target.value as IssueStatus,
                                syncToExternal: true,
                              })
                            }
                            className={cn(NATIVE_SELECT_CLASS, statusCfg && TONE_TEXT_CLASS[statusCfg.tone])}
                          >
                            {STATUS_OPTIONS.map((opt) => (
                              <option key={opt.id} value={opt.id}>
                                {opt.label}
                              </option>
                            ))}
                          </select>

                          <Button
                            variant="secondary"
                            size="sm"
                            data-testid={`task-sync-btn-${task.taskId}`}
                            onClick={() => void syncStatus(workspaceId, task.taskId)}
                            disabled={isSyncing}
                            loading={isSyncing}
                          >
                            {isSyncing ? "Syncing…" : "Sync"}
                          </Button>
                        </div>
                      </div>

                      <div className="flex items-center justify-between font-mono text-2xs text-fg-subtle">
                        <span>ID: {task.taskId.slice(0, 8)}</span>
                        {task.externalLink?.externalIssueUrl && (
                          <a
                            href={task.externalLink.externalIssueUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 font-sans text-fg-link transition-ui hover:underline outline-none focus-visible:shadow-[var(--focus-ring)]"
                          >
                            Open in {task.externalLink.provider}
                            <ExternalLink className="size-3" aria-hidden="true" />
                          </a>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {/* TAB 2: Browse Remote Issues */}
        {activeTab === "browse" && (
          <div className="flex flex-col">
            {connections.length === 0 ? (
              <EmptyState
                compact
                icon={<KeyRound />}
                title="No connections"
                description="No issue tracker connections configured."
                action={
                  <Button variant="primary" size="sm" onClick={() => setConnectModalOpen(true)}>
                    <Plus /> Connect Jira or Linear
                  </Button>
                }
              />
            ) : (
              <>
                {/* Search Form */}
                <form onSubmit={handleSearchSubmit} className="flex flex-col gap-2 border-b border-border-subtle px-3 py-2">
                  <div className="flex flex-wrap gap-2">
                    <select
                      data-testid="select-connection"
                      aria-label="Connection"
                      value={activeConnection?.id ?? ""}
                      onChange={(e) => void selectConnection(e.target.value)}
                      disabled={isSearching}
                      className={cn(NATIVE_SELECT_CLASS, "min-w-[160px] flex-1")}
                    >
                      {connections.map((c) => (
                        <option key={c.id} value={c.id}>
                          [{c.provider.toUpperCase()}] {c.name}
                        </option>
                      ))}
                    </select>

                    <select
                      data-testid="select-project"
                      aria-label="Project"
                      value={browseProjectKey}
                      onChange={(e) => setBrowseProjectKey(e.target.value)}
                      disabled={isSearching}
                      className={cn(NATIVE_SELECT_CLASS, "min-w-[140px] flex-1")}
                    >
                      <option value="">All Projects</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.key}>
                          {p.key} - {p.name}
                        </option>
                      ))}
                    </select>

                    <Input
                      size="sm"
                      type="text"
                      data-testid="select-status"
                      aria-label="Status filter"
                      placeholder="Status (e.g. In Progress)"
                      value={browseStatus}
                      disabled={isSearching}
                      onChange={(e) => setBrowseStatus(e.target.value)}
                      className="min-w-[120px] flex-1"
                    />
                  </div>

                  <div className="flex gap-2">
                    <Input
                      size="sm"
                      type="text"
                      data-testid="issue-search-input"
                      aria-label="Search issues"
                      leading={<Search />}
                      placeholder="Search query or JQL / Linear keywords..."
                      value={browseQuery}
                      disabled={isSearching}
                      onChange={(e) => setBrowseQuery(e.target.value)}
                      className="flex-1"
                    />
                    <Button type="submit" variant="primary" size="sm" data-testid="btn-search-issues" disabled={isSearching} loading={isSearching}>
                      {isSearching ? "Searching…" : "Search"}
                    </Button>
                  </div>
                </form>

                {/* Search Results */}
                {isSearching && searchResults.length === 0 && <SkeletonRows rows={4} />}

                {searchResults.length === 0 && !isSearching && (
                  <EmptyState
                    compact
                    icon={<Search />}
                    title="No remote issues"
                    description="No remote issues found for search criteria."
                  />
                )}

                {searchResults.length > 0 && (
                  <ul aria-label="Remote issues" aria-busy={isSearching || undefined}>
                    {searchResults.map((issue) => {
                      const priorityTone = PRIORITY_TONE[issue.priority] ?? PRIORITY_TONE.medium;
                      const statusCfg = STATUS_OPTIONS.find((s) => s.id === issue.status);

                      return (
                        <li
                          key={issue.id}
                          data-testid={`remote-issue-${issue.id}`}
                          className="flex items-start gap-2 border-b border-border-subtle px-3 py-2 transition-ui hover:bg-surface-hover"
                        >
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="rounded-sm bg-info-bg px-1 font-mono text-2xs font-semibold text-info">{issue.key}</span>
                              <Badge tone={priorityTone}>{sentenceCase(issue.priority)}</Badge>
                              <Badge tone={statusCfg?.tone ?? "neutral"} className="normal-case tracking-normal">
                                {statusCfg?.label ?? sentenceCase(issue.status)}
                              </Badge>
                              <span className="truncate text-md font-medium text-fg">{issue.title}</span>
                            </div>

                            {issue.description && (
                              <p className="text-sm leading-snug text-fg-muted">
                                {issue.description.slice(0, 140)}
                                {issue.description.length > 140 ? "…" : ""}
                              </p>
                            )}
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {issue.url && (
                              <Button variant="outline" size="xs" asChild>
                                <a href={issue.url} target="_blank" rel="noreferrer">
                                  Open <ExternalLink aria-hidden="true" />
                                </a>
                              </Button>
                            )}
                            <Button
                              variant="success"
                              size="xs"
                              data-testid={`btn-import-issue-${issue.id}`}
                              onClick={() => void handleImport(issue.id)}
                              disabled={isLoading}
                            >
                              <Plus /> Import Task
                            </Button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}
          </div>
        )}

        {/* TAB 3: Accounts */}
        {activeTab === "accounts" && (
          <div className="flex flex-col">
            {connections.length === 0 ? (
              <EmptyState
                compact
                icon={<KeyRound />}
                title="No accounts"
                description="No accounts connected yet."
                action={
                  <Button variant="primary" size="sm" onClick={() => setConnectModalOpen(true)}>
                    <Plus /> Connect Provider
                  </Button>
                }
              />
            ) : (
              <ul aria-label="Connected accounts">
                {connections.map((conn) => {
                  const result = connectionTestResult && connectionTestResult.id === conn.id ? connectionTestResult : null;
                  return (
                    <li
                      key={conn.id}
                      data-testid={`connection-item-${conn.id}`}
                      className="flex items-center gap-2 border-b border-border-subtle px-3 py-2 transition-ui hover:bg-surface-hover"
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <div className="flex items-center gap-2">
                          <Badge tone={PROVIDER_TONE[conn.provider] ?? "neutral"}>{conn.provider}</Badge>
                          <span className="truncate text-md font-medium text-fg">{conn.name}</span>
                        </div>
                        <div className="truncate font-mono text-2xs text-fg-subtle">{conn.baseUrl}</div>
                        {result && (
                          <div
                            role="status"
                            className={cn("flex items-center gap-1 text-xs animate-fade-in", result.ok ? "text-success" : "text-danger")}
                          >
                            {/* The glyph text is asserted by the E2E suite; keep it visible. */}
                            <span aria-hidden="true">{result.ok ? "✓ " : "✗ "}</span>
                            <span>{result.message ?? (result.ok ? "Connected" : "Error")}</span>
                          </div>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          variant="secondary"
                          size="xs"
                          data-testid={`btn-test-connection-${conn.id}`}
                          onClick={() => void handleTestConnection(conn.id)}
                          disabled={isLoading}
                        >
                          Test
                        </Button>
                        <Button
                          variant="danger"
                          size="xs"
                          data-testid={`btn-disconnect-${conn.id}`}
                          onClick={() => void disconnect(conn.id)}
                          disabled={isLoading}
                        >
                          Disconnect
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>

      {/* Connect Account Modal */}
      <Dialog open={isConnectModalOpen} onOpenChange={setConnectModalOpen}>
        <DialogContent size="sm" data-testid="connect-modal" aria-describedby="connect-modal-desc">
          <form onSubmit={handleConnectSubmit} className="flex min-h-0 flex-1 flex-col">
            <DialogHeader>
              <DialogTitle>Connect Issue Tracker</DialogTitle>
              <DialogDescription id="connect-modal-desc">
                Credentials are stored in the OS keychain and never written to logs.
              </DialogDescription>
            </DialogHeader>

            <DialogBody className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <Label htmlFor="connect-provider-select">Provider</Label>
                <select
                  id="connect-provider-select"
                  data-testid="connect-provider-select"
                  value={connectProvider}
                  onChange={(e) => setConnectProvider(e.target.value as IssueProviderType)}
                  disabled={isLoading}
                  className={cn(NATIVE_SELECT_CLASS, "h-8 w-full text-md")}
                >
                  <option value="jira">Jira Software (Cloud / Server)</option>
                  <option value="linear">Linear</option>
                  <option value="github">GitHub Issues</option>
                </select>
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor="connect-name-input">Connection Name</Label>
                <Input
                  id="connect-name-input"
                  type="text"
                  data-testid="connect-name-input"
                  required
                  disabled={isLoading}
                  placeholder="e.g. My Team Jira or Linear Core"
                  value={connectName}
                  onChange={(e) => setConnectName(e.target.value)}
                />
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor="connect-url-input">Base URL</Label>
                <Input
                  id="connect-url-input"
                  type="url"
                  data-testid="connect-url-input"
                  required
                  disabled={isLoading}
                  placeholder={connectProvider === "jira" ? "https://your-domain.atlassian.net" : "https://api.linear.app/graphql"}
                  value={connectUrl}
                  onChange={(e) => setConnectUrl(e.target.value)}
                />
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor="connect-auth-type-select">Authentication Type</Label>
                <select
                  id="connect-auth-type-select"
                  data-testid="connect-auth-type-select"
                  value={connectAuthType}
                  onChange={(e) => setConnectAuthType(e.target.value as IssueAuthType)}
                  disabled={isLoading}
                  className={cn(NATIVE_SELECT_CLASS, "h-8 w-full text-md")}
                >
                  <option value="api_token">API Token / Personal Access Token</option>
                  <option value="oauth">OAuth Bearer Token</option>
                  <option value="pat">PAT (Personal Access Token)</option>
                </select>
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor="connect-credential-input">API Token / Secret</Label>
                <Input
                  id="connect-credential-input"
                  type="password"
                  data-testid="connect-credential-input"
                  required
                  disabled={isLoading}
                  autoComplete="off"
                  placeholder="Paste secret API token or bearer token"
                  value={connectToken}
                  onChange={(e) => setConnectToken(e.target.value)}
                />
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor="connect-email-input">Email or Username (Optional)</Label>
                <Input
                  id="connect-email-input"
                  type="text"
                  data-testid="connect-email-input"
                  disabled={isLoading}
                  placeholder="e.g. user@example.com (for Jira basic auth)"
                  value={connectEmail}
                  onChange={(e) => setConnectEmail(e.target.value)}
                />
              </div>
            </DialogBody>

            <DialogFooter>
              <Button type="button" variant="ghost" data-testid="btn-cancel-connect" onClick={() => setConnectModalOpen(false)} disabled={isLoading}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" data-testid="btn-submit-connect" disabled={isLoading} loading={isLoading}>
                {isLoading ? "Connecting…" : "Save & Connect"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
