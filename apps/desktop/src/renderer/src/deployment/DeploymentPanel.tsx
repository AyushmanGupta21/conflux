/**
 * Deployment Integrations Panel (Section 55, TASK-DEPLOY-001..009).
 * Manages Vercel, Netlify, AWS, GCP, and Azure deployments, previews, production approval gates, and audit trails.
 */

import React, { useEffect, useState } from "react";
import {
  Ban,
  Check,
  CheckCircle2,
  Clock,
  Cloud,
  ExternalLink,
  Gem,
  GitBranch,
  Globe,
  Link2,
  Loader2,
  Plug,
  Plus,
  RefreshCw,
  Rocket,
  ScrollText,
  Ship,
  ShieldAlert,
  Triangle,
  TriangleAlert,
  Undo2,
  X,
  XCircle,
  Zap,
  type LucideIcon,
} from "lucide-react";
import type { DeploymentEnvironment, DeploymentProviderType, DeploymentStatus } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { sentenceCase } from "../lib/format";
import { Button } from "../components/ui/button";
import { Badge, type BadgeProps } from "../components/ui/badge";
import { Input, Label, Textarea } from "../components/ui/input";
import { EmptyState } from "../components/ui/empty-state";
import { SkeletonRows } from "../components/ui/skeleton";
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
import { useDeploymentStore } from "./deploymentStore";

interface DeploymentPanelProps {
  workspaceId: string;
}

type Tone = NonNullable<BadgeProps["tone"]>;

const PROVIDER_META: Record<DeploymentProviderType, { name: string; icon: LucideIcon; tone: Tone; text: string }> = {
  vercel: { name: "Vercel", icon: Triangle, tone: "neutral", text: "text-fg" },
  netlify: { name: "Netlify", icon: Gem, tone: "live", text: "text-live" },
  aws: { name: "AWS Amplify / CloudFront", icon: Cloud, tone: "warn", text: "text-warn" },
  gcp: { name: "Google Cloud / Firebase", icon: Globe, tone: "info", text: "text-info" },
  azure: { name: "Azure Static Web Apps", icon: Zap, tone: "agent", text: "text-agent" },
};

const STATUS_META: Record<DeploymentStatus, { tone: Tone; icon: LucideIcon; spin?: boolean }> = {
  queued: { tone: "neutral", icon: Clock },
  building: { tone: "live", icon: Loader2, spin: true },
  ready: { tone: "success", icon: CheckCircle2 },
  error: { tone: "danger", icon: XCircle },
  cancelled: { tone: "neutral", icon: Ban },
};

const ENV_TONE: Record<DeploymentEnvironment, Tone> = {
  preview: "info",
  staging: "warn",
  production: "success",
};

const AUDIT_TONE: Record<string, Tone> = {
  deployed: "success",
  approved: "success",
  rejected: "danger",
  rollback: "agent",
};

const TABS = [
  { id: "deployments", label: "Deployments", domId: "deploy-tab-deployments" },
  { id: "connections", label: "Connections", domId: "deploy-tab-connections" },
  { id: "audits", label: "Audit Log", domId: "deploy-tab-audits" },
] as const;

/** Native <select> styling (E2E drives these with selectOption; mirrors git/GitPanel.tsx branch select). */
const SELECT_CLASS =
  "h-8 w-full rounded-md border border-border bg-surface-sunken px-2.5 text-md text-fg transition-ui outline-none hover:border-border-strong focus:border-border-focus disabled:cursor-not-allowed disabled:opacity-50";

const CHIP_CLASS =
  "inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-1.5 capitalize transition-ui outline-none focus-visible:shadow-[var(--focus-ring)]";

export const DeploymentPanel: React.FC<DeploymentPanelProps> = ({ workspaceId }) => {
  const {
    connections,
    deployments,
    auditLogs,
    activeTab,
    isLoading,
    isConnectModalOpen,
    isDeployModalOpen,
    error,
    successMessage,
    testResults,
    loadAll,
    connectAccount,
    disconnectAccount,
    testConnection,
    createDeployment,
    approveProductionDeployment,
    rollback,
    setActiveTab,
    setConnectModalOpen,
    setDeployModalOpen,
    clearMessages,
  } = useDeploymentStore();

  const [envFilter, setEnvFilter] = useState<"all" | DeploymentEnvironment>("all");

  // Connect form state
  const [connectProvider, setConnectProvider] = useState<DeploymentProviderType>("vercel");
  const [connectName, setConnectName] = useState("");
  const [connectProjectId, setConnectProjectId] = useState("");
  const [connectToken, setConnectToken] = useState("");

  // Deploy form state
  const [deployConnectionId, setDeployConnectionId] = useState("");
  const [deployEnv, setDeployEnv] = useState<DeploymentEnvironment>("preview");
  const [deployBranch, setDeployBranch] = useState("main");
  const [deployCommitSha, setDeployCommitSha] = useState("");

  // Approval modal state
  const [approvingDeployId, setApprovingDeployId] = useState<string | null>(null);
  const [approvalDecision, setApprovalDecision] = useState<"approved" | "rejected">("approved");
  const [approverName, setApproverName] = useState("LeadEngineer");
  const [approvalNotes, setApprovalNotes] = useState("");

  useEffect(() => {
    if (workspaceId) {
      void loadAll(workspaceId);
    }
  }, [workspaceId, loadAll]);

  useEffect(() => {
    if (connections.length > 0 && !deployConnectionId) {
      setDeployConnectionId(connections[0]!.connectionId);
    }
  }, [connections, deployConnectionId]);

  const filteredDeployments = deployments.filter((d) =>
    envFilter === "all" ? true : d.environment === envFilter,
  );

  const handleConnectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!connectName.trim() || !connectProjectId.trim() || !connectToken.trim()) return;

    const ok = await connectAccount(workspaceId, {
      provider: connectProvider,
      name: connectName.trim(),
      projectIdOrSiteId: connectProjectId.trim(),
      token: connectToken.trim(),
    });

    if (ok) {
      setConnectName("");
      setConnectProjectId("");
      setConnectToken("");
    }
  };

  const handleDeploySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!deployConnectionId || !deployBranch.trim()) return;

    await createDeployment(workspaceId, {
      connectionId: deployConnectionId,
      environment: deployEnv,
      branch: deployBranch.trim(),
      commitSha: deployCommitSha.trim() || undefined,
    });
  };

  const handleApprovalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!approvingDeployId) return;

    const ok = await approveProductionDeployment(
      workspaceId,
      approvingDeployId,
      approvalDecision,
      approverName.trim() || "LeadEngineer",
      approvalNotes.trim() || undefined,
    );

    if (ok) {
      setApprovingDeployId(null);
      setApprovalNotes("");
    }
  };

  const tabCounts: Record<(typeof TABS)[number]["id"], number> = {
    deployments: deployments.length,
    connections: connections.length,
    audits: auditLogs.length,
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface-base text-fg">
      {/* Top Header */}
      <PanelHeader title="Deployments & Environments" />

      <div className="flex flex-col gap-2 border-b border-border-subtle px-3 py-2">
        <p className="text-xs text-fg-muted">
          Vercel, Netlify, AWS, GCP &amp; Azure integrations with production verification gates
        </p>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            id="deploy-trigger-btn"
            variant="primary"
            size="sm"
            onClick={() => setDeployModalOpen(true)}
            disabled={connections.length === 0}
          >
            <Rocket /> New Deployment
          </Button>
          <Button id="deploy-connect-btn" variant="secondary" size="sm" onClick={() => setConnectModalOpen(true)}>
            <Plus /> Connect Provider
          </Button>
          <Button id="deploy-refresh-btn" variant="ghost" size="sm" className="ml-auto" onClick={() => void loadAll(workspaceId)}>
            <RefreshCw className={cn(isLoading && "animate-spin-slow")} /> Refresh
          </Button>
        </div>
      </div>

      {/* Messages */}
      {error && (
        <div role="alert" className="flex items-start gap-2 border-b border-danger/30 bg-danger-bg px-3 py-2 text-xs text-danger animate-slide-down">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <Button variant="ghost" size="icon-sm" className="-my-1 text-danger hover:text-danger" aria-label="Dismiss" onClick={clearMessages}>
            <X />
          </Button>
        </div>
      )}
      {successMessage && (
        <div role="status" className="flex items-start gap-2 border-b border-success/30 bg-success-bg px-3 py-2 text-xs text-success animate-slide-down">
          <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">{successMessage}</span>
          <Button variant="ghost" size="icon-sm" className="-my-1 text-success hover:text-success" aria-label="Dismiss" onClick={clearMessages}>
            <X />
          </Button>
        </div>
      )}

      {/* Navigation Subtabs */}
      <div role="tablist" aria-label="Deployment sections" className="flex h-[34px] shrink-0 items-stretch gap-1 border-b border-border-subtle px-1">
        {TABS.map((tab) => {
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={tab.domId}
              aria-selected={isActive}
              onClick={() => setActiveTab(tab.id)}
              className={cn(
                "relative inline-flex items-center gap-1.5 px-2.5 text-sm font-medium transition-ui outline-none focus-visible:shadow-[inset_var(--focus-ring)]",
                "after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:transition-ui",
                isActive ? "text-fg after:bg-primary" : "text-fg-muted hover:text-fg after:bg-transparent",
              )}
            >
              {tab.label}
              <span className="tabular-nums text-2xs text-fg-subtle">{tabCounts[tab.id]}</span>
            </button>
          );
        })}
      </div>

      {/* Main Content Area */}
      <div role="tabpanel" className="min-h-0 flex-1 overflow-auto">
        {/* TAB 1: DEPLOYMENTS */}
        {activeTab === "deployments" && (
          <div className="flex flex-col">
            {/* Filter Bar */}
            <div className="flex items-center gap-1 border-b border-border-subtle px-2 py-1 text-xs">
              <span className="text-label mr-1">Env</span>
              {(["all", "preview", "staging", "production"] as const).map((env) => {
                const isActive = envFilter === env;
                return (
                  <button
                    key={env}
                    type="button"
                    aria-pressed={isActive}
                    onClick={() => setEnvFilter(env)}
                    className={cn(CHIP_CLASS, isActive ? "bg-surface-selected text-fg" : "text-fg-muted hover:bg-surface-hover hover:text-fg")}
                  >
                    {env}
                  </button>
                );
              })}
            </div>

            {isLoading && deployments.length === 0 ? (
              <SkeletonRows rows={4} />
            ) : filteredDeployments.length === 0 ? (
              <EmptyState
                compact
                icon={<Ship />}
                title="No Deployments Found"
                description="Trigger a preview deployment or connect a provider to get started."
                action={
                  <Button variant="primary" size="sm" onClick={() => setDeployModalOpen(true)} disabled={connections.length === 0}>
                    <Rocket /> Trigger Deployment
                  </Button>
                }
              />
            ) : (
              <ul className="flex flex-col gap-2 p-2" aria-label="Deployments">
                {filteredDeployments.map((d) => {
                  const meta = PROVIDER_META[d.provider] || PROVIDER_META.vercel;
                  const ProviderIcon = meta.icon;
                  const status = STATUS_META[d.status] ?? STATUS_META.queued;
                  const StatusIcon = status.icon;
                  const isPendingApproval =
                    d.environment === "production" && d.approvalStatus === "pending";

                  return (
                    <li
                      key={d.deploymentId}
                      data-testid={`deployment-card-${d.deploymentId}`}
                      className={cn(
                        "flex flex-col gap-2 rounded-md border bg-surface-raised p-3 transition-ui",
                        isPendingApproval ? "border-warn/50" : "border-border-subtle hover:border-border",
                      )}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge tone={meta.tone}>
                          <ProviderIcon aria-hidden="true" />
                          {meta.name}
                        </Badge>
                        <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">{d.name}</span>
                        <Badge tone={ENV_TONE[d.environment] ?? "neutral"}>{sentenceCase(d.environment)}</Badge>
                        <Badge tone={status.tone}>
                          <StatusIcon className={cn(status.spin && "animate-spin-slow")} aria-hidden="true" />
                          {sentenceCase(d.status)}
                        </Badge>

                        {d.externalId && d.status === "ready" && (
                          <Button
                            id={`rollback-btn-${d.deploymentId}`}
                            variant="ghost"
                            size="xs"
                            onClick={() => void rollback(workspaceId, d.deploymentId)}
                            title="Restore environment to this deployment"
                          >
                            <Undo2 /> Rollback
                          </Button>
                        )}
                      </div>

                      {/* Meta information */}
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-2xs text-fg-subtle">
                        {d.branch && (
                          <span className="inline-flex items-center gap-1">
                            <GitBranch className="size-3" aria-hidden="true" />
                            <span>
                              Branch: <strong className="font-semibold text-fg-muted">{d.branch}</strong>
                            </span>
                          </span>
                        )}
                        {d.commitSha && (
                          <span>
                            Commit: <code className="text-info">{d.commitSha.slice(0, 7)}</code>
                          </span>
                        )}
                        {d.rollbackOfDeploymentId && (
                          <span className="inline-flex items-center gap-1 text-agent">
                            <Undo2 className="size-3" aria-hidden="true" />
                            <span>Restored from: {d.rollbackOfDeploymentId.slice(0, 16)}</span>
                          </span>
                        )}
                        <span className="tabular-nums">Created: {new Date(d.createdAt).toLocaleTimeString()}</span>
                      </div>

                      {/* URLs */}
                      {(d.previewUrl || d.productionUrl) && (
                        <div className="flex flex-col gap-1 text-xs">
                          {d.previewUrl && (
                            <a
                              href={d.previewUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex min-w-0 items-center gap-1.5 rounded-sm text-fg-link transition-ui outline-none hover:underline focus-visible:shadow-[var(--focus-ring)]"
                            >
                              <Link2 className="size-3.5 shrink-0" aria-hidden="true" />
                              <span className="truncate">Preview URL: {d.previewUrl}</span>
                              <ExternalLink className="size-3 shrink-0 opacity-70" aria-hidden="true" />
                            </a>
                          )}
                          {d.productionUrl && (
                            <a
                              href={d.productionUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex min-w-0 items-center gap-1.5 rounded-sm font-medium text-success transition-ui outline-none hover:underline focus-visible:shadow-[var(--focus-ring)]"
                            >
                              <Globe className="size-3.5 shrink-0" aria-hidden="true" />
                              <span className="truncate">Production URL: {d.productionUrl}</span>
                              <ExternalLink className="size-3 shrink-0 opacity-70" aria-hidden="true" />
                            </a>
                          )}
                        </div>
                      )}

                      {/* TASK-DEPLOY-008: Production Verification & Approval Gate */}
                      {isPendingApproval && (
                        <div className="flex flex-col gap-2 rounded-md border border-warn/40 bg-warn-bg p-2.5">
                          <div className="flex items-start gap-2">
                            <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden="true" />
                            <div className="min-w-0">
                              <p className="text-xs font-semibold text-warn">Production Approval Gate Active</p>
                              <p className="text-xs text-fg-muted">
                                Local verification checks must pass and explicit human sign-off is required before deploying.
                              </p>
                            </div>
                          </div>

                          <div className="flex items-center justify-end gap-1.5">
                            <Button
                              id={`reject-btn-${d.deploymentId}`}
                              variant="danger"
                              size="xs"
                              onClick={() => {
                                setApprovingDeployId(d.deploymentId);
                                setApprovalDecision("rejected");
                              }}
                            >
                              <X /> Reject
                            </Button>
                            <Button
                              id={`approve-btn-${d.deploymentId}`}
                              variant="success"
                              size="xs"
                              onClick={() => {
                                setApprovingDeployId(d.deploymentId);
                                setApprovalDecision("approved");
                              }}
                            >
                              <Check /> Sign-off &amp; Deploy
                            </Button>
                          </div>
                        </div>
                      )}

                      {d.approvalStatus === "approved" && (
                        <p className="inline-flex items-center gap-1.5 text-xs text-success">
                          <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
                          <span>
                            Approved by <strong>{d.approvedBy || "Human Approver"}</strong>
                          </span>
                        </p>
                      )}
                      {d.approvalStatus === "rejected" && (
                        <p className="inline-flex items-start gap-1.5 text-xs text-danger">
                          <XCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                          <span>
                            Rejected by <strong>{d.approvedBy || "Reviewer"}</strong>: {d.errorMessage}
                          </span>
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {/* TAB 2: CONNECTIONS */}
        {activeTab === "connections" && (
          <div className="flex flex-col">
            {isLoading && connections.length === 0 ? (
              <SkeletonRows rows={3} />
            ) : connections.length === 0 ? (
              <EmptyState
                compact
                icon={<Plug />}
                title="No Deployment Providers Connected"
                description="Connect your Vercel, Netlify, AWS, GCP, or Azure account with an API token."
                action={
                  <Button variant="primary" size="sm" onClick={() => setConnectModalOpen(true)}>
                    <Plus /> Connect Provider
                  </Button>
                }
              />
            ) : (
              <ul className="flex flex-col gap-2 p-2" aria-label="Provider connections">
                {connections.map((c) => {
                  const meta = PROVIDER_META[c.provider] || PROVIDER_META.vercel;
                  const ProviderIcon = meta.icon;
                  const testResult = testResults[c.connectionId];

                  return (
                    <li
                      key={c.connectionId}
                      data-testid={`connection-card-${c.connectionId}`}
                      className="flex flex-col gap-2 rounded-md border border-border-subtle bg-surface-raised p-3 transition-ui hover:border-border"
                    >
                      <div className="flex items-start gap-2.5">
                        <span
                          className={cn(
                            "flex size-8 shrink-0 items-center justify-center rounded-md border border-border-subtle bg-surface-sunken [&_svg]:size-4",
                            meta.text,
                          )}
                        >
                          <ProviderIcon aria-hidden="true" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <strong className="truncate text-sm font-medium text-fg">{c.name}</strong>
                            <Badge tone={c.status === "connected" ? "success" : "danger"}>{sentenceCase(c.status)}</Badge>
                          </div>
                          <p className="mt-0.5 truncate text-xs text-fg-muted">
                            {meta.name} · Project/Site ID:{" "}
                            <code className="font-mono text-2xs text-fg">{c.projectIdOrSiteId}</code>
                          </p>
                          {testResult && (
                            <p
                              role="status"
                              className={cn("mt-1 inline-flex items-center gap-1 text-xs", testResult.ok ? "text-success" : "text-danger")}
                            >
                              {testResult.ok ? (
                                "✓ Connection active"
                              ) : (
                                <>
                                  <XCircle className="size-3.5 shrink-0" aria-hidden="true" />
                                  <span>Error: {testResult.message}</span>
                                </>
                              )}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <Button
                          id={`test-conn-btn-${c.connectionId}`}
                          variant="secondary"
                          size="xs"
                          onClick={() => void testConnection(workspaceId, c.connectionId)}
                        >
                          <Plug /> Test
                        </Button>
                        <Button
                          id={`disconnect-btn-${c.connectionId}`}
                          variant="danger"
                          size="xs"
                          className="ml-auto"
                          onClick={() => void disconnectAccount(workspaceId, c.connectionId)}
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

        {/* TAB 3: AUDIT TRAIL (TASK-DEPLOY-009) */}
        {activeTab === "audits" && (
          <div className="flex flex-col">
            {isLoading && auditLogs.length === 0 ? (
              <SkeletonRows rows={5} />
            ) : auditLogs.length === 0 ? (
              <EmptyState
                compact
                icon={<ScrollText />}
                title="No Audit Logs Recorded"
                description="Deployment requests, verification gates, approvals, and rollbacks will be logged here."
              />
            ) : (
              <ul className="flex flex-col gap-1.5 p-2" aria-label="Deployment audit log">
                {auditLogs.map((log) => {
                  let parsedDetails: Record<string, unknown> = {};
                  try {
                    parsedDetails = JSON.parse(log.detailsJson);
                  } catch {}

                  return (
                    <li
                      key={log.auditId}
                      data-testid={`audit-log-${log.auditId}`}
                      className="flex flex-col gap-1 rounded-md border border-border-subtle bg-surface-raised px-3 py-2 transition-ui hover:border-border"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge tone={AUDIT_TONE[log.action] ?? "info"}>{sentenceCase(log.action)}</Badge>
                        <span className="ml-auto font-mono text-2xs tabular-nums text-fg-subtle">
                          {new Date(log.timestamp).toLocaleString()}
                        </span>
                      </div>
                      <p className="text-xs text-fg">
                        Actor: <strong>{log.actor}</strong> · Deployment:{" "}
                        <code className="font-mono text-2xs text-fg-muted">{log.deploymentId.slice(0, 18)}</code>
                      </p>
                      <p className="break-all font-mono text-2xs text-fg-subtle">{JSON.stringify(parsedDetails)}</p>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>

      {/* MODAL: Connect Provider */}
      <Dialog open={isConnectModalOpen} onOpenChange={setConnectModalOpen}>
        <DialogContent size="md" aria-describedby="deploy-connect-desc">
          <DialogHeader>
            <DialogTitle>Connect Deployment Provider</DialogTitle>
            <DialogDescription id="deploy-connect-desc">
              Add a provider account with an API token to deploy from this workspace.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleConnectSubmit} className="flex min-h-0 flex-1 flex-col">
            <DialogBody className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="connect-provider-select">Provider</Label>
                <select
                  id="connect-provider-select"
                  className={SELECT_CLASS}
                  value={connectProvider}
                  onChange={(e) => setConnectProvider(e.target.value as DeploymentProviderType)}
                >
                  <option value="vercel">Vercel</option>
                  <option value="netlify">Netlify</option>
                  <option value="aws">AWS (Amplify / CloudFront)</option>
                  <option value="gcp">Google Cloud Run / Firebase</option>
                  <option value="azure">Azure Static Web Apps</option>
                </select>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="connect-name-input">Connection Display Name</Label>
                <Input
                  id="connect-name-input"
                  type="text"
                  placeholder="e.g. Production Vercel App"
                  value={connectName}
                  onChange={(e) => setConnectName(e.target.value)}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="connect-project-input">Project ID / Site ID / App ID</Label>
                <Input
                  id="connect-project-input"
                  type="text"
                  placeholder="e.g. prj_xyz123 or my-site"
                  value={connectProjectId}
                  onChange={(e) => setConnectProjectId(e.target.value)}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="connect-token-input">API Token / Secret Key (Stored securely in Keychain)</Label>
                <Input
                  id="connect-token-input"
                  type="password"
                  placeholder="Bearer token or secret key"
                  value={connectToken}
                  onChange={(e) => setConnectToken(e.target.value)}
                />
              </div>
            </DialogBody>

            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => setConnectModalOpen(false)}>
                Cancel
              </Button>
              <Button id="connect-submit-btn" type="submit" variant="primary" loading={isLoading}>
                {isLoading ? "Connecting..." : "Save Connection"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* MODAL: New Deployment */}
      <Dialog open={isDeployModalOpen} onOpenChange={setDeployModalOpen}>
        <DialogContent size="md" aria-describedby="deploy-new-desc">
          <DialogHeader>
            <DialogTitle>Trigger New Deployment</DialogTitle>
            <DialogDescription id="deploy-new-desc">
              Choose a connected provider account, target environment, and branch.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleDeploySubmit} className="flex min-h-0 flex-1 flex-col">
            <DialogBody className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="deploy-conn-select">Target Provider Account</Label>
                <select
                  id="deploy-conn-select"
                  className={SELECT_CLASS}
                  value={deployConnectionId}
                  onChange={(e) => setDeployConnectionId(e.target.value)}
                >
                  {connections.map((c) => (
                    <option key={c.connectionId} value={c.connectionId}>
                      {c.name} ({c.provider})
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="deploy-env-select">Environment</Label>
                <select
                  id="deploy-env-select"
                  className={SELECT_CLASS}
                  value={deployEnv}
                  onChange={(e) => setDeployEnv(e.target.value as DeploymentEnvironment)}
                >
                  <option value="preview">Preview (Ephemeral URL)</option>
                  <option value="staging">Staging</option>
                  <option value="production">Production (Requires Approval Gate)</option>
                </select>
                {deployEnv === "production" && (
                  <p className="inline-flex items-start gap-1.5 text-xs text-warn animate-fade-in">
                    <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                    <span>Production deployments require verification check pass &amp; human approval.</span>
                  </p>
                )}
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="deploy-branch-input">Git Branch</Label>
                <Input
                  id="deploy-branch-input"
                  type="text"
                  placeholder="e.g. main or feature/auth"
                  value={deployBranch}
                  onChange={(e) => setDeployBranch(e.target.value)}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="deploy-sha-input">Commit SHA (Optional)</Label>
                <Input
                  id="deploy-sha-input"
                  type="text"
                  placeholder="Optional commit hash"
                  value={deployCommitSha}
                  onChange={(e) => setDeployCommitSha(e.target.value)}
                  className="font-mono"
                />
              </div>
            </DialogBody>

            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => setDeployModalOpen(false)}>
                Cancel
              </Button>
              <Button id="deploy-submit-btn" type="submit" variant="primary" loading={isLoading}>
                {isLoading ? "Starting..." : "Trigger Deployment"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* MODAL: Production Sign-off / Review */}
      <Dialog
        open={approvingDeployId !== null}
        onOpenChange={(open) => {
          if (!open) setApprovingDeployId(null);
        }}
      >
        <DialogContent size="md" aria-describedby="deploy-approval-desc">
          <DialogHeader>
            <DialogTitle>
              {approvalDecision === "approved" ? "Approve Production Deployment" : "Reject Deployment"}
            </DialogTitle>
            <DialogDescription id="deploy-approval-desc">
              {approvalDecision === "approved"
                ? "Confirming this will execute deployment and route production traffic."
                : "Rejecting this will abort the queued deployment and notify the team."}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleApprovalSubmit} className="flex min-h-0 flex-1 flex-col">
            <DialogBody className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="approver-name-input">Reviewer Name</Label>
                <Input
                  id="approver-name-input"
                  type="text"
                  value={approverName}
                  onChange={(e) => setApproverName(e.target.value)}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="approver-notes-input">Notes / Sign-off Justification</Label>
                <Textarea
                  id="approver-notes-input"
                  placeholder="e.g. All test suites and manual checks passed on preview."
                  value={approvalNotes}
                  onChange={(e) => setApprovalNotes(e.target.value)}
                  rows={3}
                />
              </div>
            </DialogBody>

            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => setApprovingDeployId(null)}>
                Cancel
              </Button>
              <Button
                id="confirm-approval-btn"
                type="submit"
                variant={approvalDecision === "approved" ? "success" : "danger"}
                loading={isLoading}
              >
                {approvalDecision === "approved" ? <Check /> : <X />}
                {isLoading
                  ? "Submitting..."
                  : approvalDecision === "approved"
                    ? "Confirm & Deploy"
                    : "Confirm Rejection"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
};
