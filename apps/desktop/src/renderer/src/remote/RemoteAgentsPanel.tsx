import React, { useEffect, useState } from "react";
import {
  Server,
  Plus,
  X,
  Copy,
  Check,
  KeyRound,
  ShieldCheck,
  SlidersHorizontal,
  Cpu,
  Tag,
  Ban,
  Trash2,
  Timer,
  FileClock,
  TriangleAlert,
  CircleCheck,
  Loader2,
  PowerOff,
} from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { Input, Label, FieldHint } from "../components/ui/input";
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
import { useRemoteAgentStore } from "./remoteAgentStore";
import { useExecutionStore } from "../execution/executionStore";
import { ExecutionPlacementModal } from "../execution/ExecutionPlacementModal";
import { sentenceCase } from "../lib/format";

type Tone = "neutral" | "live" | "info" | "agent" | "warn" | "danger" | "success" | "outline";

/** Runner / lease / result status → semantic tone (never color alone: the label is always rendered). */
const STATUS_TONE: Record<string, Tone> = {
  // runners
  online: "success",
  busy: "live",
  draining: "warn",
  offline: "neutral",
  // leases
  active: "success",
  expired: "neutral",
  revoked: "danger",
  consumed: "info",
  // results
  completed: "success",
  failed: "danger",
  cancelled: "neutral",
};

/**
 * Remote Agent Runners (Section 57): fleet registry, scoped capability leases and reconciled
 * execution results. Every data-testid / id / label used by remoteAgentIntegration.e2e is kept.
 */
export const RemoteAgentsPanel: React.FC = () => {
  const {
    runners,
    leases,
    results,
    activeTab,
    isLoading,
    error,
    successMessage,
    isRegisterModalOpen,
    newRunnerToken,
    loadRunners,
    loadLeases,
    loadResults,
    registerRunner,
    unregisterRunner,
    drainRunner,
    revokeLease,
    setActiveTab,
    setRegisterModalOpen,
    clearMessages,
  } = useRemoteAgentStore();

  const setPolicyModalOpen = useExecutionStore((s) => s.setPolicyModalOpen);

  const [formName, setFormName] = useState("");
  const [formTags, setFormTags] = useState("linux, docker");
  const [formCaps, setFormCaps] = useState("terminal:exec, fs:read, fs:write");
  const [copiedToken, setCopiedToken] = useState(false);

  useEffect(() => {
    void loadRunners();
  }, [loadRunners]);

  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formName.trim()) return;

    const tags = formTags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    const capabilities = formCaps
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean);

    await registerRunner({
      name: formName.trim(),
      tags,
      capabilities,
      environment: {
        os: "linux",
        arch: "x64",
        cpuCount: 8,
        totalMemoryMb: 16384,
        runnerVersion: "1.0.0",
      },
    });

    setFormName("");
  };

  const handleCopyToken = () => {
    if (newRunnerToken) {
      void navigator.clipboard.writeText(newRunnerToken);
      setCopiedToken(true);
      setTimeout(() => setCopiedToken(false), 2000);
    }
  };

  const getStatusBadge = (status: string) => (
    <Badge tone={STATUS_TONE[status] ?? "neutral"}>{sentenceCase(status)}</Badge>
  );

  return (
    <div data-testid="remote-agents-panel" className="flex h-full min-h-0 flex-col bg-surface-base text-fg">
      {/* Header */}
      <PanelHeader
        title="Remote Agent Runners"
        actions={
          <>
            {isLoading ? (
              <Loader2 className="size-3.5 animate-spin-slow text-fg-subtle" aria-label="Loading" role="status" />
            ) : null}
            <Button variant="ghost" size="xs" data-testid="execution-policy-btn" onClick={() => setPolicyModalOpen(true)}>
              <SlidersHorizontal /> Placement Policy
            </Button>
            <Button variant="primary" size="xs" data-testid="remote-register-runner-btn" onClick={() => setRegisterModalOpen(true)}>
              <Plus /> Register Runner
            </Button>
          </>
        }
      >
        <Tooltip content="Distributed nodes, scoped capability leases, and artifact reconciliation">
          <span className="inline-flex cursor-default">
            <Badge tone="success">
              <ShieldCheck aria-hidden="true" /> HMAC &amp; Sandboxed
            </Badge>
          </span>
        </Tooltip>
      </PanelHeader>

      {/* Messages */}
      {error && (
        <div
          data-testid="remote-error-banner"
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
          data-testid="remote-success-banner"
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

      {/* Navigation Tabs */}
      <Tabs
        value={activeTab}
        onValueChange={(value) => setActiveTab(value as "runners" | "leases" | "results")}
        className="shrink-0"
      >
        <TabsList appearance="line" className="w-full border-b border-border-subtle px-1" aria-label="Remote agent sections">
          <TabsTrigger value="runners" data-testid="remote-tab-runners">
            <Server className="size-3.5" aria-hidden="true" />
            Runners
            <span className="tabular-nums text-fg-subtle">({runners.length})</span>
          </TabsTrigger>
          <TabsTrigger value="leases" data-testid="remote-tab-leases">
            <KeyRound className="size-3.5" aria-hidden="true" />
            Active Leases
            <span className="tabular-nums text-fg-subtle">({leases.length})</span>
          </TabsTrigger>
          <TabsTrigger value="results" data-testid="remote-tab-results">
            <FileClock className="size-3.5" aria-hidden="true" />
            Reconciled Results
            <span className="tabular-nums text-fg-subtle">({results.length})</span>
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {/* Content Area */}
      <div className="min-h-0 flex-1 overflow-auto">
        {/* Tab 1: Runners */}
        {activeTab === "runners" && (
          <div className="animate-fade-in">
            {runners.length === 0 ? (
              isLoading ? (
                <SkeletonRows rows={4} />
              ) : (
                <EmptyState
                  data-testid="no-runners-message"
                  icon={<Server />}
                  title="No remote runners registered"
                  description="Register a remote runner to enable sandboxed offloaded task execution."
                  action={
                    <Button variant="secondary" size="sm" onClick={() => setRegisterModalOpen(true)}>
                      <Plus /> Register Runner
                    </Button>
                  }
                />
              )
            ) : (
              <ul aria-label="Remote runners" className="flex flex-col">
                {runners.map((runner) => {
                  const canDrain = runner.status !== "draining" && runner.status !== "offline";
                  return (
                    <li
                      key={runner.id}
                      data-testid={`runner-card-${runner.id}`}
                      className={cn(
                        "flex flex-col gap-1.5 border-b border-border-subtle px-3 py-2 transition-ui hover:bg-surface-hover",
                        runner.status === "offline" && "opacity-70",
                      )}
                    >
                      <div className="flex items-start gap-2">
                        <Server
                          className={cn(
                            "mt-0.5 size-3.5 shrink-0",
                            runner.status === "online" ? "text-success" : runner.status === "busy" ? "text-live" : runner.status === "draining" ? "text-warn" : "text-fg-subtle",
                          )}
                          aria-hidden="true"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-md font-semibold text-fg">{runner.name}</span>
                            {getStatusBadge(runner.status)}
                          </div>
                          <div className="mt-0.5 font-mono text-2xs text-fg-subtle">ID: {runner.id}</div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          {canDrain && (
                            <Button
                              variant="outline"
                              size="xs"
                              data-testid={`remote-drain-btn-${runner.id}`}
                              disabled={isLoading}
                              onClick={() => void drainRunner(runner.id)}
                            >
                              <PowerOff /> Drain
                            </Button>
                          )}
                          <Button
                            variant="danger"
                            size="xs"
                            className="ml-1"
                            data-testid={`remote-unregister-btn-${runner.id}`}
                            disabled={isLoading}
                            onClick={() => void unregisterRunner(runner.id)}
                          >
                            <Trash2 /> Unregister
                          </Button>
                        </div>
                      </div>

                      <div className="flex flex-col gap-1 pl-[22px] text-xs">
                        <div className="flex items-center gap-1.5 text-fg-muted">
                          <Cpu className="size-3 shrink-0 text-fg-subtle" aria-hidden="true" />
                          <span>
                            <span className="text-fg-subtle">Env:</span> {runner.environment.os} ({runner.environment.arch}),{" "}
                            {runner.environment.cpuCount} Cores, {Math.round(runner.environment.totalMemoryMb / 1024)}GB RAM
                          </span>
                        </div>
                        {runner.currentRunId && (
                          <div className="flex items-center gap-1.5 text-warn">
                            <Loader2 className="size-3 shrink-0 animate-spin-slow" aria-hidden="true" />
                            <span>
                              <span className="font-semibold">Active Run:</span>{" "}
                              <span className="font-mono text-2xs">{runner.currentRunId}</span>
                            </span>
                          </div>
                        )}

                        {(runner.tags.length > 0 || runner.capabilities.length > 0) && (
                          <div className="flex flex-wrap items-center gap-1">
                            {runner.tags.length > 0 && <Tag className="size-3 shrink-0 text-fg-subtle" aria-hidden="true" />}
                            {runner.tags.map((tag) => (
                              <Badge key={tag} tone="outline" size="sm" className="normal-case tracking-normal">
                                #{tag}
                              </Badge>
                            ))}
                            {runner.capabilities.map((cap) => (
                              <Badge key={cap} tone="info" size="sm" className="normal-case tracking-normal">
                                {cap}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {/* Tab 2: Leases */}
        {activeTab === "leases" && (
          <div className="animate-fade-in">
            {leases.length === 0 ? (
              isLoading ? (
                <SkeletonRows rows={4} />
              ) : (
                <EmptyState
                  data-testid="no-leases-message"
                  compact
                  icon={<KeyRound />}
                  title="No active leases"
                  description="No active capability leases currently granted."
                  action={
                    <Button variant="ghost" size="sm" onClick={() => void loadLeases()} disabled={isLoading}>
                      Refresh
                    </Button>
                  }
                />
              )
            ) : (
              <ul aria-label="Capability leases" className="flex flex-col">
                {leases.map((lease) => (
                  <li
                    key={lease.id}
                    data-testid={`lease-card-${lease.id}`}
                    className="flex items-center gap-2 border-b border-border-subtle px-3 py-2 transition-ui hover:bg-surface-hover"
                  >
                    <KeyRound
                      className={cn("size-3.5 shrink-0", lease.status === "active" ? "text-success" : "text-fg-subtle")}
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-semibold text-fg">
                          Lease: <span className="font-mono text-xs">{lease.id}</span>
                        </span>
                        {getStatusBadge(lease.status)}
                      </div>
                      <div className="mt-0.5 font-mono text-2xs text-fg-subtle">
                        Runner: {lease.runnerId} | Run: {lease.runId}
                      </div>
                      {lease.allowedCapabilities.length > 0 && (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {lease.allowedCapabilities.map((c) => (
                            <Badge key={c} tone="info" size="sm" className="normal-case tracking-normal">
                              {c}
                            </Badge>
                          ))}
                        </div>
                      )}
                    </div>
                    {lease.status === "active" && (
                      <Button
                        variant="danger"
                        size="xs"
                        className="ml-auto shrink-0"
                        data-testid={`remote-revoke-lease-btn-${lease.id}`}
                        disabled={isLoading}
                        onClick={() => void revokeLease(lease.id, "Admin revoked via dashboard")}
                      >
                        <Ban /> Revoke Lease
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Tab 3: Reconciled Results */}
        {activeTab === "results" && (
          <div className="animate-fade-in">
            {results.length === 0 ? (
              isLoading ? (
                <SkeletonRows rows={4} />
              ) : (
                <EmptyState
                  data-testid="no-results-message"
                  compact
                  icon={<FileClock />}
                  title="No results yet"
                  description="No execution results reconciled yet."
                  action={
                    <Button variant="ghost" size="sm" onClick={() => void loadResults()} disabled={isLoading}>
                      Refresh
                    </Button>
                  }
                />
              )
            ) : (
              <ul aria-label="Reconciled results" className="flex flex-col">
                {results.map((res) => (
                  <li
                    key={res.id}
                    data-testid={`result-card-${res.id}`}
                    className="flex items-start gap-2 border-b border-border-subtle px-3 py-2 transition-ui hover:bg-surface-hover"
                  >
                    {res.status === "completed" ? (
                      <CircleCheck className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
                    ) : res.status === "failed" ? (
                      <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-danger" aria-hidden="true" />
                    ) : (
                      <Ban className="mt-0.5 size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-semibold text-fg">
                          Run: <span className="font-mono text-xs">{res.runId}</span>
                        </span>
                        <span className="inline-flex items-center gap-1 font-mono text-2xs tabular-nums text-fg-subtle">
                          <Timer className="size-3" aria-hidden="true" />({res.durationMs}ms)
                        </span>
                        {getStatusBadge(res.status)}
                      </div>
                      <p className="mt-1 text-xs text-fg-muted">{res.outputSummary}</p>
                      <div className="mt-1 font-mono text-2xs text-fg-subtle">
                        Runner: {res.runnerId} | Lease: {res.leaseId} | Tools: {res.toolCallsCount}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {/* Register Runner Modal */}
      <Dialog
        open={isRegisterModalOpen}
        onOpenChange={(open) => {
          if (!open) setRegisterModalOpen(false);
        }}
      >
        <DialogContent size="md" data-testid="register-runner-modal" aria-describedby="register-runner-desc">
          <DialogHeader>
            <DialogTitle>Register Remote Runner</DialogTitle>
            <DialogDescription id="register-runner-desc">
              {newRunnerToken
                ? "Credentials were generated for this runner. Store the token in the runner's secret store."
                : "Registers a distributed execution node. A one-time HMAC secret is generated on submit."}
            </DialogDescription>
          </DialogHeader>

          {newRunnerToken ? (
            <>
              <DialogBody className="flex flex-col gap-3">
                <div className="flex items-start gap-2 rounded-md border border-success/30 bg-success-bg px-3 py-2 animate-fade-in" role="status">
                  <CircleCheck className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-semibold text-success">Runner Registered!</div>
                    <div className="mt-0.5 text-xs text-fg-muted">Copy this HMAC secret token now. It will not be shown again:</div>
                  </div>
                </div>
                <div className="flex flex-col gap-1">
                  <Label>HMAC secret token</Label>
                  <div
                    data-testid="remote-runner-token-display"
                    className="select-all break-all rounded-md border border-border bg-surface-sunken p-2 font-mono text-xs text-fg"
                  >
                    {newRunnerToken}
                  </div>
                  <FieldHint>Treat this value as a credential. It is never logged or persisted in plaintext.</FieldHint>
                </div>
              </DialogBody>
              <DialogFooter>
                <Button variant={copiedToken ? "success" : "secondary"} data-testid="copy-token-btn" onClick={handleCopyToken}>
                  {copiedToken ? (
                    <>
                      <Check /> Copied!
                    </>
                  ) : (
                    <>
                      <Copy /> Copy Token
                    </>
                  )}
                </Button>
                <Button variant="primary" onClick={() => setRegisterModalOpen(false)}>
                  Done
                </Button>
              </DialogFooter>
            </>
          ) : (
            <form onSubmit={(e) => void handleRegisterSubmit(e)} className="flex min-h-0 flex-1 flex-col">
              <DialogBody className="flex flex-col gap-3">
                <div className="flex flex-col gap-1">
                  <Label htmlFor="runner-name-input">Runner Name:</Label>
                  <Input
                    id="runner-name-input"
                    data-testid="remote-runner-name-input"
                    type="text"
                    required
                    value={formName}
                    onChange={(e) => setFormName(e.target.value)}
                    placeholder="e.g. GPU Worker 01"
                  />
                </div>

                <div className="flex flex-col gap-1">
                  <Label htmlFor="runner-tags-input">Tags (comma separated):</Label>
                  <Input
                    id="runner-tags-input"
                    data-testid="remote-runner-tags-input"
                    type="text"
                    value={formTags}
                    onChange={(e) => setFormTags(e.target.value)}
                    placeholder="e.g. linux, gpu, docker"
                  />
                  <FieldHint>Tags are used by the placement policy to match work to runners.</FieldHint>
                </div>

                <div className="flex flex-col gap-1">
                  <Label htmlFor="runner-caps-input">Capabilities (comma separated):</Label>
                  <Input
                    id="runner-caps-input"
                    data-testid="remote-runner-caps-input"
                    type="text"
                    className="font-mono"
                    value={formCaps}
                    onChange={(e) => setFormCaps(e.target.value)}
                    placeholder="e.g. terminal:exec, fs:read, git:commit"
                  />
                  <FieldHint>Each lease issued to this runner is scoped to a subset of these capabilities.</FieldHint>
                </div>
              </DialogBody>

              <DialogFooter>
                <Button variant="ghost" onClick={() => setRegisterModalOpen(false)}>
                  Cancel
                </Button>
                <Button type="submit" variant="primary" data-testid="remote-runner-submit-btn" disabled={isLoading} loading={isLoading}>
                  <KeyRound /> Generate Credentials
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
      <ExecutionPlacementModal />
    </div>
  );
};
