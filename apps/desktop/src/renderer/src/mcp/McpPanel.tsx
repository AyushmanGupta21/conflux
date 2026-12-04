import React, { useEffect, useState } from "react";
import {
  Plug,
  Plus,
  X,
  Search,
  Play,
  Square,
  Activity,
  Ban,
  Trash2,
  FlaskConical,
  ShieldCheck,
  ShieldAlert,
  FolderLock,
  GlobeLock,
  ScrollText,
  Wrench,
  TriangleAlert,
  CircleCheck,
  Loader2,
} from "lucide-react";
import type { McpTransportType, McpToolDefinition, McpServerStatus, McpHealthStatus, RiskClass, DecisionState } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { sentenceCase } from "../lib/format";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { Input, Textarea, Label, FieldHint } from "../components/ui/input";
import { Checkbox } from "../components/ui/checkbox";
import { EmptyState } from "../components/ui/empty-state";
import { SkeletonRows } from "../components/ui/skeleton";
import { Tooltip } from "../components/ui/tooltip";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import { PanelHeader } from "../components/ui/resizable";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { useMcpStore } from "./mcpStore";

type Tone = "neutral" | "live" | "info" | "agent" | "warn" | "danger" | "success" | "outline";

const SERVER_STATUS_TONE: Record<McpServerStatus, Tone> = {
  disconnected: "neutral",
  connecting: "live",
  connected: "success",
  error: "danger",
  revoked: "danger",
};

const HEALTH_TONE: Record<McpHealthStatus, Tone> = {
  healthy: "success",
  degraded: "warn",
  unhealthy: "danger",
};

const RISK_TONE: Record<RiskClass, Tone> = {
  low: "success",
  medium: "info",
  high: "warn",
  critical: "danger",
};

const CAPABILITY_OPTIONS = ["mcp:invoke", "files:read", "files:write", "terminal:write", "network:outbound"];

/** Shared classes for native selects (same treatment as git/GitPanel.tsx branch select). */
const NATIVE_SELECT_CLASS =
  "rounded-md border border-border bg-surface-sunken text-fg transition-ui hover:border-border-strong focus:border-border-focus disabled:cursor-not-allowed disabled:opacity-50 outline-none";

function decisionTone(decision: DecisionState, action: string): string {
  if (decision === "ALLOW") return "text-success";
  if (action === "revoke") return "text-danger";
  if (decision === "ASK_USER") return "text-warn";
  return "text-danger";
}

function parseArguments(input: string): string[] {
  const matchRegex = /[^\s"']+|"([^"]*)"|'([^']*)'/g;
  const args: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = matchRegex.exec(input)) !== null) {
    if (match[1] !== undefined) {
      args.push(match[1]);
    } else if (match[2] !== undefined) {
      args.push(match[2]);
    } else {
      args.push(match[0]);
    }
  }
  return args;
}

interface McpPanelProps {
  workspaceId?: string;
}

/**
 * MCP Tool Gateway (Section 56): server registry, discovered capability manifests and the
 * tamper-evident audit trail. Every id / data-testid / label used by mcpIntegration.e2e is kept.
 */
export const McpPanel: React.FC<McpPanelProps> = ({ workspaceId }) => {
  const {
    servers,
    auditLogs,
    activeTab,
    isLoading,
    error,
    successMessage,
    isAddModalOpen,
    isTestToolModalOpen,
    selectedToolForTest,
    toolTestResult,
    loadServers,
    registerServer,
    unregisterServer,
    startServer,
    stopServer,
    checkHealth,
    revokeServer,
    updateToolStatus,
    loadAuditLogs,
    invokeTool,
    setActiveTab,
    setAddModalOpen,
    openTestToolModal,
    closeTestToolModal,
    clearMessages,
  } = useMcpStore();

  // Add Server Form State
  const [formName, setFormName] = useState("");
  const [formCommand, setFormCommand] = useState("");
  const [formArgs, setFormArgs] = useState("");
  const [formDesc, setFormDesc] = useState("");
  const [formTransport, setFormTransport] = useState<McpTransportType>("stdio");
  const [formCaps, setFormCaps] = useState<string[]>(["mcp:invoke", "files:read"]);
  const [formAutoStart, setFormAutoStart] = useState(false);

  // Tool Filter & Test Run State
  const [toolSearch, setToolSearch] = useState("");
  const [serverFilter, setServerFilter] = useState<string>("all");
  const [testParamsJson, setTestParamsJson] = useState("{}");

  // Revoke modal state
  const [revokeTargetServerId, setRevokeTargetServerId] = useState<string | null>(null);
  const [revokeReason, setRevokeReason] = useState("");

  useEffect(() => {
    void loadServers(workspaceId);
    void loadAuditLogs();
  }, [workspaceId, loadServers, loadAuditLogs]);

  // Aggregate all tools across servers
  const allTools: Array<{ serverId: string; serverName: string; tool: McpToolDefinition }> = [];
  for (const s of servers) {
    if (s.status !== "revoked" && s.manifest?.tools) {
      for (const t of s.manifest.tools) {
        allTools.push({ serverId: s.id, serverName: s.name, tool: t });
      }
    }
  }

  const filteredTools = allTools.filter(({ serverId, tool }) => {
    if (serverFilter !== "all" && serverId !== serverFilter) return false;
    if (toolSearch.trim()) {
      const q = toolSearch.toLowerCase();
      return tool.name.toLowerCase().includes(q) || tool.description.toLowerCase().includes(q);
    }
    return true;
  });

  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formName.trim() || !formCommand.trim()) return;

    const parsedArgs = parseArguments(formArgs.trim());
    const success = await registerServer(workspaceId ?? "default-ws", {
      name: formName.trim(),
      command: formCommand.trim(),
      args: parsedArgs,
      description: formDesc.trim(),
      transport: formTransport,
      allowedCapabilities: formCaps,
      autoStart: formAutoStart,
    });

    if (success) {
      setFormName("");
      setFormCommand("");
      setFormArgs("");
      setFormDesc("");
      setFormCaps(["mcp:invoke", "files:read"]);
      setFormAutoStart(false);
    }
  };

  const handleExecuteTestTool = async () => {
    if (!selectedToolForTest) return;
    try {
      const parsed = JSON.parse(testParamsJson);
      await invokeTool(selectedToolForTest.serverId, selectedToolForTest.tool.name, parsed);
    } catch {
      alert("Invalid JSON parameters");
    }
  };

  const handleConfirmRevoke = async () => {
    if (!revokeTargetServerId) return;
    await revokeServer(revokeTargetServerId, revokeReason.trim() || undefined);
    setRevokeTargetServerId(null);
    setRevokeReason("");
  };

  const revokeTarget = revokeTargetServerId ? servers.find((s) => s.id === revokeTargetServerId) : undefined;

  return (
    <div data-testid="mcp-panel" className="flex h-full min-h-0 flex-col bg-surface-base text-fg">
      {/* Header */}
      <PanelHeader
        title="MCP Tool Gateway"
        actions={
          <>
            {isLoading ? (
              <Loader2 className="size-3.5 animate-spin-slow text-fg-subtle" aria-label="Loading" role="status" />
            ) : null}
            <Button variant="primary" size="xs" data-testid="mcp-add-server-btn" onClick={() => setAddModalOpen(true)}>
              <Plus /> Add MCP Server
            </Button>
          </>
        }
      >
        <Tooltip content="Model Context Protocol server registry, dynamic manifests, and security confinement">
          <span className="inline-flex cursor-default">
            <Badge tone="outline">
              <ShieldCheck aria-hidden="true" /> Sandboxed &amp; Audited
            </Badge>
          </span>
        </Tooltip>
      </PanelHeader>

      {/* Messages */}
      {error && (
        <div
          data-testid="mcp-error-banner"
          role="alert"
          className="flex shrink-0 items-center gap-2 border-b border-border-subtle bg-danger-bg px-3 py-1.5 text-sm text-danger animate-slide-down"
        >
          <TriangleAlert className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{error}</span>
          <Button variant="ghost" size="icon-sm" className="text-danger hover:text-danger" onClick={clearMessages} aria-label="Dismiss error">
            <X />
          </Button>
        </div>
      )}

      {successMessage && (
        <div
          data-testid="mcp-success-banner"
          role="status"
          className="flex shrink-0 items-center gap-2 border-b border-border-subtle bg-success-bg px-3 py-1.5 text-sm text-success animate-slide-down"
        >
          <CircleCheck className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{successMessage}</span>
          <Button variant="ghost" size="icon-sm" className="text-success hover:text-success" onClick={clearMessages} aria-label="Dismiss message">
            <X />
          </Button>
        </div>
      )}

      {/* Subtabs Bar */}
      <Tabs
        value={activeTab}
        onValueChange={(value) => {
          const tab = value as "servers" | "tools" | "audit";
          setActiveTab(tab);
          if (tab === "audit") void loadAuditLogs();
        }}
        className="shrink-0"
      >
        <TabsList appearance="line" className="w-full border-b border-border-subtle px-1" aria-label="MCP sections">
          <TabsTrigger value="servers" data-testid="mcp-tab-servers">
            <Plug className="size-3.5" aria-hidden="true" />
            Servers
            <span className="tabular-nums text-fg-subtle">({servers.length})</span>
          </TabsTrigger>
          <TabsTrigger value="tools" data-testid="mcp-tab-tools">
            <Wrench className="size-3.5" aria-hidden="true" />
            Capabilities &amp; Tools
            <span className="tabular-nums text-fg-subtle">({allTools.length})</span>
          </TabsTrigger>
          <TabsTrigger value="audit" data-testid="mcp-tab-audit">
            <ScrollText className="size-3.5" aria-hidden="true" />
            Security &amp; Audit
            <span className="tabular-nums text-fg-subtle">({auditLogs.length})</span>
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {/* Content Area */}
      <div className="min-h-0 flex-1 overflow-auto">
        {/* TAB 1: SERVERS */}
        {activeTab === "servers" && (
          <div className="animate-fade-in">
            {servers.length === 0 ? (
              isLoading ? (
                <SkeletonRows rows={4} />
              ) : (
                <EmptyState
                  icon={<Plug />}
                  title="No MCP Servers Registered"
                  description="Register an MCP server running on stdio to expose specialized tools, context, and prompts."
                  action={
                    <Button variant="secondary" size="sm" onClick={() => setAddModalOpen(true)}>
                      <Plus /> Register First Server
                    </Button>
                  }
                />
              )
            ) : (
              <ul aria-label="MCP servers" className="flex flex-col">
                {servers.map((s) => {
                  const isConnected = s.status === "connected";
                  const isRevoked = s.status === "revoked";

                  return (
                    <li
                      key={s.id}
                      data-testid={`mcp-server-card-${s.id}`}
                      className={cn(
                        "group/server flex flex-col gap-1.5 border-b border-border-subtle px-3 py-2 transition-ui hover:bg-surface-hover",
                        isRevoked && "opacity-70",
                      )}
                    >
                      <div className="flex items-start gap-2">
                        <Plug
                          className={cn("mt-0.5 size-3.5 shrink-0", isConnected ? "text-success" : isRevoked ? "text-danger" : "text-fg-subtle")}
                          aria-hidden="true"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-md font-semibold text-fg">{s.name}</span>

                            {/* Status badge (the "●" prefix is asserted by the E2E suite) */}
                            <Badge data-testid={`mcp-status-${s.id}`} tone={SERVER_STATUS_TONE[s.status] ?? "neutral"}>
                              ● {sentenceCase(s.status)}
                            </Badge>

                            {/* Health badge */}
                            {isConnected && (
                              <Badge data-testid={`mcp-health-${s.id}`} tone={HEALTH_TONE[s.healthStatus] ?? "neutral"}>
                                <Activity aria-hidden="true" /> Health: {s.healthStatus}
                              </Badge>
                            )}

                            {s.latencyMs !== null && s.latencyMs !== undefined && (
                              <span className="font-mono text-2xs tabular-nums text-fg-subtle">{s.latencyMs}ms</span>
                            )}
                          </div>

                          {s.description && <p className="mt-0.5 text-xs text-fg-muted">{s.description}</p>}
                        </div>

                        {/* Actions */}
                        <div className="flex shrink-0 items-center gap-1">
                          {!isRevoked && (
                            <>
                              {!isConnected ? (
                                <Button
                                  variant="success"
                                  size="xs"
                                  data-testid={`mcp-start-btn-${s.id}`}
                                  disabled={isLoading}
                                  onClick={() => void startServer(s.id)}
                                >
                                  <Play /> Connect
                                </Button>
                              ) : (
                                <>
                                  <Button variant="ghost" size="xs" data-testid={`mcp-ping-btn-${s.id}`} onClick={() => void checkHealth(s.id)}>
                                    <Activity /> Ping
                                  </Button>
                                  <Button
                                    variant="outline"
                                    size="xs"
                                    data-testid={`mcp-stop-btn-${s.id}`}
                                    disabled={isLoading}
                                    onClick={() => void stopServer(s.id)}
                                  >
                                    <Square /> Stop
                                  </Button>
                                </>
                              )}

                              <Button
                                variant="danger"
                                size="xs"
                                className="ml-1"
                                data-testid={`mcp-revoke-btn-${s.id}`}
                                onClick={() => {
                                  setRevokeTargetServerId(s.id);
                                  setRevokeReason("Manual operator revocation");
                                }}
                              >
                                <Ban /> Revoke
                              </Button>
                            </>
                          )}

                          <Button
                            variant="ghost"
                            size="xs"
                            className="text-fg-subtle"
                            data-testid={`mcp-remove-btn-${s.id}`}
                            disabled={isLoading}
                            onClick={() => {
                              if (confirm(`Remove MCP server '${s.name}'?`)) {
                                void unregisterServer(s.id);
                              }
                            }}
                          >
                            <Trash2 /> Delete
                          </Button>
                        </div>
                      </div>

                      {/* Technical Details */}
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pl-[22px] text-xs">
                        <div className="flex min-w-0 items-center gap-1">
                          <span className="text-fg-subtle">Command:</span>
                          <code className="truncate rounded-sm bg-surface-sunken px-1 font-mono text-2xs text-fg-muted">
                            {s.command} {s.args.join(" ")}
                          </code>
                        </div>

                        <div className="flex flex-wrap items-center gap-1">
                          <span className="text-fg-subtle">Capabilities:</span>
                          {s.allowedCapabilities.map((cap) => (
                            <Badge key={cap} tone="info" size="sm" className="normal-case tracking-normal">
                              {cap}
                            </Badge>
                          ))}
                        </div>

                        {s.manifest?.tools && (
                          <div className="flex items-center gap-1">
                            <span className="text-fg-subtle">Tools:</span>
                            <span className="font-semibold tabular-nums text-fg">{s.manifest.tools.length}</span>
                          </div>
                        )}
                      </div>

                      {s.errorMessage && (
                        <div className="flex items-start gap-1.5 pl-[22px] text-xs text-danger" role="alert">
                          <TriangleAlert className="mt-px size-3 shrink-0" aria-hidden="true" />
                          <span className="min-w-0 break-words">Error: {s.errorMessage}</span>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {/* TAB 2: CAPABILITIES & TOOLS */}
        {activeTab === "tools" && (
          <div className="flex h-full min-h-0 flex-col animate-fade-in">
            {/* Filters */}
            <div className="flex shrink-0 items-center gap-2 border-b border-border-subtle px-3 py-1.5">
              <Input
                size="sm"
                type="search"
                leading={<Search />}
                placeholder="Search tools by name or description..."
                aria-label="Search tools"
                value={toolSearch}
                onChange={(e) => setToolSearch(e.target.value)}
                className="flex-1"
              />

              <select
                value={serverFilter}
                onChange={(e) => setServerFilter(e.target.value)}
                aria-label="Filter by server"
                className={cn(NATIVE_SELECT_CLASS, "h-7 max-w-[200px] px-2 text-sm")}
              >
                <option value="all">All Servers ({allTools.length} tools)</option>
                {servers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.manifest?.tools?.length ?? 0})
                  </option>
                ))}
              </select>
            </div>

            {filteredTools.length === 0 ? (
              isLoading && allTools.length === 0 ? (
                <SkeletonRows rows={4} />
              ) : (
                <EmptyState
                  compact
                  icon={<Wrench />}
                  title={allTools.length === 0 ? "No tools discovered" : "No matching tools"}
                  description="No tools match the selected filters or no connected servers have exposed tools."
                  action={
                    toolSearch || serverFilter !== "all" ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setToolSearch("");
                          setServerFilter("all");
                        }}
                      >
                        Clear filters
                      </Button>
                    ) : undefined
                  }
                />
              )
            ) : (
              <ul aria-label="MCP tools" className="flex flex-col">
                {filteredTools.map(({ serverId, serverName, tool }) => (
                  <li
                    key={`${serverId}-${tool.name}`}
                    data-testid={`mcp-tool-row-${tool.name}`}
                    className={cn(
                      "flex items-center gap-3 border-b border-border-subtle px-3 py-2 transition-ui hover:bg-surface-hover",
                      !tool.enabled && "opacity-60",
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate font-mono text-sm font-semibold text-fg">{tool.name}</span>
                        <Badge tone="outline" size="sm" className="normal-case tracking-normal">
                          {serverName}
                        </Badge>
                        <Badge tone={RISK_TONE[tool.riskClass] ?? "neutral"} size="sm">
                          {sentenceCase(tool.riskClass)}
                        </Badge>
                        <Badge tone="info" size="sm" className="normal-case tracking-normal">
                          {tool.requiredCapability}
                        </Badge>
                      </div>

                      {tool.description && <p className="mt-0.5 truncate text-xs text-fg-muted">{tool.description}</p>}
                    </div>

                    <div className="flex shrink-0 items-center gap-3">
                      <label className="flex cursor-pointer select-none items-center gap-1.5 text-xs text-fg-muted">
                        <Checkbox
                          checked={Boolean(tool.autoApprove)}
                          aria-label={`Auto-approve ${tool.name}`}
                          onCheckedChange={(checked) =>
                            void updateToolStatus(serverId, tool.name, {
                              autoApprove: checked === true,
                            })
                          }
                        />
                        Auto-Approve
                      </label>

                      <label
                        className={cn(
                          "flex cursor-pointer select-none items-center gap-1.5 text-xs",
                          tool.enabled ? "text-success" : "text-fg-subtle",
                        )}
                      >
                        <Checkbox
                          checked={tool.enabled}
                          aria-label={`Enable ${tool.name}`}
                          onCheckedChange={(checked) =>
                            void updateToolStatus(serverId, tool.name, {
                              enabled: checked === true,
                            })
                          }
                        />
                        Enabled
                      </label>

                      <Button
                        variant="primary"
                        size="xs"
                        data-testid={`mcp-test-tool-btn-${tool.name}`}
                        onClick={() => openTestToolModal(serverId, tool)}
                      >
                        <FlaskConical /> Test Run
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* TAB 3: SECURITY & AUDIT */}
        {activeTab === "audit" && (
          <div className="animate-fade-in">
            {/* Sandbox Policy Overview */}
            <div className="grid grid-cols-1 gap-px border-b border-border-subtle bg-border-subtle md:grid-cols-2">
              <div className="flex items-start gap-2 bg-surface-base px-3 py-2">
                <FolderLock className="mt-0.5 size-3.5 shrink-0 text-info" aria-hidden="true" />
                <div className="min-w-0">
                  <div className="text-label text-info">Filesystem Sandbox Containment</div>
                  <p className="mt-0.5 text-xs text-fg-muted">
                    All incoming path arguments strictly resolved within workspace bounds via resolveWithinWorkspace. Directory traversal (../) blocked. Sensitive files (.env, private keys) denied.
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-2 bg-surface-base px-3 py-2">
                <GlobeLock className="mt-0.5 size-3.5 shrink-0 text-info" aria-hidden="true" />
                <div className="min-w-0">
                  <div className="text-label text-info">Network Isolation &amp; SSRF Shield</div>
                  <p className="mt-0.5 text-xs text-fg-muted">
                    Outbound HTTP/HTTPS parameters inspected via validateUrlSafety. Blocks loopback (127.0.0.1), private subnets (10.0.0.0/8, 192.168.0.0/16), and cloud metadata (169.254.169.254).
                  </p>
                </div>
              </div>
            </div>

            {/* Audit Log Table */}
            <div className="flex items-center gap-1.5 px-3 pb-1 pt-2">
              <ScrollText className="size-3.5 text-fg-subtle" aria-hidden="true" />
              <span className="text-label">Tamper-Evident Tool Audit Logs</span>
              <span className="text-2xs tabular-nums text-fg-subtle">({auditLogs.length})</span>
            </div>

            {auditLogs.length === 0 ? (
              isLoading ? (
                <SkeletonRows rows={4} />
              ) : (
                <EmptyState
                  compact
                  icon={<ScrollText />}
                  title="No audit entries"
                  description="No audit entries recorded yet. Tool invocations, approvals, and revocations will appear here."
                />
              )
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-xs" aria-label="Tool audit log">
                  <thead>
                    <tr className="border-b border-border-subtle text-left">
                      <th scope="col" className="text-label px-3 py-1.5 font-semibold">Timestamp</th>
                      <th scope="col" className="text-label px-3 py-1.5 font-semibold">Server</th>
                      <th scope="col" className="text-label px-3 py-1.5 font-semibold">Tool</th>
                      <th scope="col" className="text-label px-3 py-1.5 font-semibold">Action</th>
                      <th scope="col" className="text-label px-3 py-1.5 font-semibold">Decision</th>
                      <th scope="col" className="text-label px-3 py-1.5 font-semibold">Duration</th>
                      <th scope="col" className="text-label px-3 py-1.5 font-semibold">Details</th>
                    </tr>
                  </thead>
                  <tbody>
                    {auditLogs.map((log) => (
                      <tr key={log.id} className="border-b border-border-subtle transition-ui hover:bg-surface-hover">
                        <td className="whitespace-nowrap px-3 py-1.5 font-mono text-2xs tabular-nums text-fg-subtle">
                          {new Date(log.timestamp).toLocaleTimeString()}
                        </td>
                        <td className="px-3 py-1.5 font-medium text-fg">{log.serverName}</td>
                        <td className="px-3 py-1.5">
                          <code className="font-mono text-2xs text-fg">{log.toolName}</code>
                        </td>
                        <td className="px-3 py-1.5">
                          <span className="rounded-sm bg-surface-sunken px-1.5 py-px text-2xs text-fg-muted">{log.action}</span>
                        </td>
                        <td className="px-3 py-1.5">
                          <span className={cn("font-semibold", decisionTone(log.decisionState, log.action))}>{log.decisionState}</span>
                        </td>
                        <td className="whitespace-nowrap px-3 py-1.5 font-mono text-2xs tabular-nums text-fg-subtle">
                          {log.executionDurationMs !== undefined ? `${log.executionDurationMs}ms` : "-"}
                        </td>
                        <td className="max-w-[320px] truncate px-3 py-1.5 text-fg-muted">
                          {log.errorMessage ?? log.outputSummary ?? log.reason ?? "-"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>

      {/* MODAL 1: ADD MCP SERVER */}
      <Dialog
        open={isAddModalOpen}
        onOpenChange={(open) => {
          if (!open) setAddModalOpen(false);
        }}
      >
        <DialogContent size="md" data-testid="mcp-add-server-modal" aria-describedby="mcp-add-server-desc">
          <DialogHeader>
            <DialogTitle>Register New MCP Server</DialogTitle>
            <DialogDescription id="mcp-add-server-desc">
              The process runs confined to the workspace sandbox with only the capabilities granted below.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={(e) => void handleRegisterSubmit(e)} className="flex min-h-0 flex-1 flex-col">
            <DialogBody className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <Label htmlFor="mcp-input-name">Server Name</Label>
                <Input
                  id="mcp-input-name"
                  type="text"
                  required
                  data-testid="mcp-input-name"
                  placeholder="e.g. Local Tools Server"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="flex flex-col gap-1">
                  <Label htmlFor="mcp-input-command">Command</Label>
                  <Input
                    id="mcp-input-command"
                    type="text"
                    required
                    data-testid="mcp-input-command"
                    placeholder="node, python, npx"
                    className="font-mono"
                    value={formCommand}
                    onChange={(e) => setFormCommand(e.target.value)}
                  />
                </div>

                <div className="flex flex-col gap-1">
                  <Label htmlFor="mcp-input-transport">Transport</Label>
                  <select
                    id="mcp-input-transport"
                    value={formTransport}
                    onChange={(e) => setFormTransport(e.target.value as McpTransportType)}
                    className={cn(NATIVE_SELECT_CLASS, "h-8 w-full px-2.5 text-md")}
                  >
                    <option value="stdio">stdio (Standard IO)</option>
                    <option value="sse">SSE (Server-Sent Events)</option>
                    <option value="websocket">WebSocket</option>
                  </select>
                </div>
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor="mcp-input-args">Arguments (space separated)</Label>
                <Input
                  id="mcp-input-args"
                  type="text"
                  data-testid="mcp-input-args"
                  placeholder="e.g. ./server.js --flag"
                  className="font-mono"
                  value={formArgs}
                  onChange={(e) => setFormArgs(e.target.value)}
                />
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor="mcp-input-desc">Description (optional)</Label>
                <Input
                  id="mcp-input-desc"
                  type="text"
                  placeholder="Brief summary of capabilities"
                  value={formDesc}
                  onChange={(e) => setFormDesc(e.target.value)}
                />
              </div>

              <fieldset className="flex flex-col gap-1.5">
                <legend className="text-xs font-medium text-fg-muted">Allowed Capabilities</legend>
                <div className="grid grid-cols-2 gap-1.5">
                  {CAPABILITY_OPTIONS.map((cap) => (
                    <label key={cap} className="flex cursor-pointer select-none items-center gap-2 text-sm text-fg">
                      <Checkbox
                        checked={formCaps.includes(cap)}
                        onCheckedChange={(checked) => {
                          if (checked === true) {
                            setFormCaps([...formCaps, cap]);
                          } else {
                            setFormCaps(formCaps.filter((c) => c !== cap));
                          }
                        }}
                      />
                      <span className="font-mono text-xs">{cap}</span>
                    </label>
                  ))}
                </div>
                <FieldHint>Capabilities are enforced by the policy engine on every tool call.</FieldHint>
              </fieldset>

              <label className="flex cursor-pointer select-none items-center gap-2 text-sm text-fg">
                <Checkbox checked={formAutoStart} onCheckedChange={(checked) => setFormAutoStart(checked === true)} />
                Auto-connect on registration
              </label>
            </DialogBody>

            <DialogFooter>
              <Button variant="ghost" onClick={() => setAddModalOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" data-testid="mcp-submit-btn" disabled={isLoading} loading={isLoading}>
                {isLoading ? "Saving..." : "Register Server"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* MODAL 2: TEST RUN TOOL */}
      <Dialog
        open={isTestToolModalOpen && !!selectedToolForTest}
        onOpenChange={(open) => {
          if (!open) closeTestToolModal();
        }}
      >
        {selectedToolForTest ? (
          <DialogContent size="md" data-testid="mcp-test-tool-modal" aria-describedby="mcp-test-tool-desc">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <FlaskConical className="size-4 text-agent" aria-hidden="true" />
                Test Run: <span className="font-mono">{selectedToolForTest.tool.name}</span>
              </DialogTitle>
              <DialogDescription id="mcp-test-tool-desc">
                {selectedToolForTest.tool.description || "No description provided."}
              </DialogDescription>
            </DialogHeader>

            <DialogBody className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <Label htmlFor="mcp-test-params-input">Parameters (JSON)</Label>
                <Textarea
                  id="mcp-test-params-input"
                  rows={5}
                  data-testid="mcp-test-params-input"
                  className="font-mono text-xs"
                  spellCheck={false}
                  value={testParamsJson}
                  onChange={(e) => setTestParamsJson(e.target.value)}
                />
                <FieldHint>Invocation goes through the policy engine and the sandboxed gateway; the result is audited.</FieldHint>
              </div>

              {toolTestResult && (
                <div className="flex flex-col gap-1 animate-fade-in">
                  <Label>Result Output</Label>
                  <pre
                    data-testid="mcp-test-result"
                    className="m-0 max-h-[150px] overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-surface-sunken p-2 font-mono text-xs text-info"
                  >
                    {toolTestResult}
                  </pre>
                </div>
              )}
            </DialogBody>

            <DialogFooter>
              <Button variant="ghost" data-testid="mcp-close-test-btn" onClick={closeTestToolModal}>
                Close
              </Button>
              <Button
                variant="primary"
                data-testid="mcp-execute-test-btn"
                disabled={isLoading}
                loading={isLoading}
                onClick={() => void handleExecuteTestTool()}
              >
                {isLoading ? (
                  "Executing..."
                ) : (
                  <>
                    <Play /> Execute
                  </>
                )}
              </Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>

      {/* MODAL 3: REVOKE CONFIRMATION */}
      <Dialog
        open={revokeTargetServerId !== null}
        onOpenChange={(open) => {
          if (!open) setRevokeTargetServerId(null);
        }}
      >
        <DialogContent size="sm" data-testid="mcp-revoke-modal" aria-describedby="mcp-revoke-desc" className="border-danger/40">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-danger">
              <ShieldAlert className="size-4" aria-hidden="true" />
              Confirm Server Revocation
            </DialogTitle>
            <DialogDescription id="mcp-revoke-desc">
              Revocation immediately terminates the server process, deregisters all exposed tools from the agent runtime, and permanently blocks future executions until re-authorized.
            </DialogDescription>
          </DialogHeader>

          <DialogBody className="flex flex-col gap-3">
            {revokeTarget ? (
              <div className="flex items-center gap-2 text-sm">
                <Plug className="size-3.5 text-fg-subtle" aria-hidden="true" />
                <span className="font-semibold text-fg">{revokeTarget.name}</span>
                <Badge tone={SERVER_STATUS_TONE[revokeTarget.status] ?? "neutral"}>{sentenceCase(revokeTarget.status)}</Badge>
              </div>
            ) : null}
            <div className="flex flex-col gap-1">
              <Label htmlFor="mcp-revoke-reason-input">Revocation Reason (Audit Log)</Label>
              <Input
                id="mcp-revoke-reason-input"
                type="text"
                data-testid="mcp-revoke-reason-input"
                placeholder="e.g. Policy violation or suspicious process behavior"
                value={revokeReason}
                onChange={(e) => setRevokeReason(e.target.value)}
              />
            </div>
          </DialogBody>

          <DialogFooter>
            <Button variant="ghost" onClick={() => setRevokeTargetServerId(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              className="ml-auto"
              data-testid="mcp-confirm-revoke-btn"
              disabled={isLoading}
              loading={isLoading}
              onClick={() => void handleConfirmRevoke()}
            >
              <Ban /> Revoke Immediately
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};
