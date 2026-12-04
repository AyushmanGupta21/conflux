import React, { useEffect, useState } from "react";
import { Cpu, FlaskConical, History, Play, ShieldCheck, Save, X, CircleCheck, CircleAlert, GitBranch, Route } from "lucide-react";
import type { ExecutionPlacementMode } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { Checkbox } from "../components/ui/checkbox";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { EmptyState } from "../components/ui/empty-state";
import { Input, Label, FieldHint } from "../components/ui/input";
import { Progress } from "../components/ui/progress";
import { SkeletonLines, SkeletonRows } from "../components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs";
import { useExecutionStore } from "./executionStore";
import { sentenceCase } from "../lib/format";

interface ExecutionPlacementModalProps {
  workspaceId?: string;
  onClose?: () => void;
}

type PlacementTab = "policy" | "simulator" | "history";

const MODE_TONE: Record<string, "success" | "info" | "agent"> = {
  local: "success",
  remote: "info",
  hybrid: "agent",
};

/** Native <select> (E2E drives it with selectOption) styled like git/GitPanel.tsx's branch select. */
const SELECT_CLASS =
  "h-8 w-full min-w-0 rounded-md border border-border bg-surface-sunken px-2.5 text-md text-fg transition-ui hover:border-border-strong focus:border-border-focus outline-none disabled:cursor-not-allowed disabled:opacity-50";

/**
 * Execution Placement Policy & Fallback (Section 58, TASK-EXEC-001..004).
 * Policy configuration · 5-factor placement simulator · decision history.
 * Every data-testid used by executionPlacement.e2e.spec.ts is preserved.
 */
export const ExecutionPlacementModal: React.FC<ExecutionPlacementModalProps> = ({
  workspaceId = "default",
  onClose,
}) => {
  const {
    policy,
    decisions,
    simulatedDecision,
    isPolicyModalOpen,
    isLoading,
    isSimulating,
    error,
    successMessage,
    loadPolicy,
    updatePolicy,
    loadDecisions,
    simulatePlacement,
    setPolicyModalOpen,
    clearMessages,
  } = useExecutionStore();

  const [activeTab, setActiveTab] = useState<PlacementTab>("policy");

  // Policy form state
  const [defaultMode, setDefaultMode] = useState<ExecutionPlacementMode>("local");
  const [strictPrivacy, setStrictPrivacy] = useState(true);
  const [maxCpu, setMaxCpu] = useState(85);
  const [maxMem, setMaxMem] = useState(4096);
  const [preferGpu, setPreferGpu] = useState(true);
  const [allowFallbacks, setAllowFallbacks] = useState(true);

  // Simulator form state
  const [simCaps, setSimCaps] = useState("terminal:exec, fs:read");
  const [simFiles, setSimFiles] = useState("");
  const [simInteractive, setSimInteractive] = useState(false);

  useEffect(() => {
    if (isPolicyModalOpen) {
      void loadPolicy(workspaceId);
      void loadDecisions(15);
    }
  }, [isPolicyModalOpen, workspaceId, loadPolicy, loadDecisions]);

  useEffect(() => {
    if (policy) {
      setDefaultMode(policy.defaultMode);
      setStrictPrivacy(policy.strictPrivacy);
      setMaxCpu(policy.maxLocalCpuPercent);
      setMaxMem(policy.maxLocalMemoryMb);
      setPreferGpu(policy.preferGpuRemote);
      setAllowFallbacks(policy.allowFallbacks);
    }
  }, [policy]);

  if (!isPolicyModalOpen) return null;

  const handleClose = () => {
    clearMessages();
    setPolicyModalOpen(false);
    onClose?.();
  };

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    await updatePolicy(workspaceId, {
      defaultMode,
      strictPrivacy,
      maxLocalCpuPercent: Number(maxCpu),
      maxLocalMemoryMb: Number(maxMem),
      preferGpuRemote: preferGpu,
      allowFallbacks,
    });
  };

  const handleRunSimulation = async (e: React.FormEvent) => {
    e.preventDefault();
    const capabilities = simCaps
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const filesToAccess = simFiles
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    await simulatePlacement({
      workspaceId,
      requiredCapabilities: capabilities.length > 0 ? capabilities : undefined,
      filesToAccess: filesToAccess.length > 0 ? filesToAccess : undefined,
      isInteractive: simInteractive,
    });
  };

  const renderFactorBar = (
    label: string,
    score: number,
    verdict: string,
    testId: string,
    invertColors = false
  ) => {
    // Higher score is generally better; for risk, 100 means high risk (needs isolated remote)
    let tone: "success" | "warn" | "danger" = "success";
    if (invertColors) {
      if (score > 60) tone = "danger";
      else if (score > 30) tone = "warn";
      else tone = "success";
    } else {
      if (score < 40) tone = "danger";
      else if (score < 70) tone = "warn";
      else tone = "success";
    }
    const toneText = tone === "danger" ? "text-danger" : tone === "warn" ? "text-warn" : "text-success";
    const value = Math.min(100, Math.max(0, score));

    return (
      <div data-testid={testId} className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-3 text-sm">
          <span className="font-medium text-fg">{label}</span>
          <span className="text-xs text-fg-muted">
            <span className="tabular-nums">{score}/100</span> · <strong className={cn("font-semibold", toneText)}>{verdict.replace(/_/g, " ")}</strong>
          </span>
        </div>
        <Progress value={value} tone={tone} aria-label={`${label}: ${score} of 100`} className="h-1.5" />
      </div>
    );
  };

  const policyFormId = "execution-policy-form";
  const simFormId = "execution-sim-form";

  return (
    <Dialog
      open={isPolicyModalOpen}
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
    >
      <DialogContent size="lg" hideClose data-testid="execution-placement-modal" aria-describedby="execution-placement-desc" className="max-h-[85vh]">
        <DialogHeader>
          <div className="flex items-center gap-2.5">
            <span className="flex size-7 items-center justify-center rounded-md bg-agent-bg text-agent">
              <Route className="size-4" aria-hidden="true" />
            </span>
            <DialogTitle>Execution Placement Policy &amp; Fallback</DialogTitle>
            <Badge tone="agent">5-Factor Engine</Badge>
          </div>
          <DialogDescription id="execution-placement-desc">
            Decide where agent work runs — local host, remote fleet, or a hybrid split — and simulate the privacy, resource, risk, latency and tooling verdicts before committing.
          </DialogDescription>
          <Button
            variant="ghost"
            size="icon-sm"
            className="absolute right-2 top-2"
            data-testid="execution-modal-close-btn"
            aria-label="Close dialog"
            onClick={handleClose}
          >
            <X />
          </Button>
        </DialogHeader>

        <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as PlacementTab)} className="flex min-h-0 flex-1 flex-col">
          <TabsList appearance="line" className="min-h-9 w-full shrink-0 border-b border-border-subtle px-2">
            <TabsTrigger value="policy" data-testid="tab-policy">
              <ShieldCheck /> Policy Configuration
            </TabsTrigger>
            <TabsTrigger value="simulator" data-testid="tab-simulator">
              <FlaskConical /> Placement Simulator
            </TabsTrigger>
            <TabsTrigger value="history" data-testid="tab-history">
              <History /> Decision History ({decisions.length})
            </TabsTrigger>
          </TabsList>

          {/* Status alerts (E2E asserts on the inline banners) */}
          {error ? (
            <div
              data-testid="execution-error-msg"
              role="alert"
              className="mx-4 mt-3 flex items-start gap-2 rounded-md border border-danger/40 bg-danger-bg px-3 py-2 text-xs text-danger animate-fade-in"
            >
              <CircleAlert className="mt-px size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1">{error}</span>
            </div>
          ) : null}
          {successMessage ? (
            <div
              data-testid="execution-success-msg"
              role="status"
              className="mx-4 mt-3 flex items-start gap-2 rounded-md border border-success/40 bg-success-bg px-3 py-2 text-xs text-success animate-fade-in"
            >
              <CircleCheck className="mt-px size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1">{successMessage}</span>
            </div>
          ) : null}

          <DialogBody className="flex flex-col gap-4">
            <TabsContent value="policy" className="flex flex-col gap-4">
              {isLoading && !policy ? (
                <div className="flex flex-col gap-4" aria-busy="true">
                  <SkeletonLines lines={3} />
                  <SkeletonRows rows={3} />
                </div>
              ) : (
                <form id={policyFormId} onSubmit={handleSavePolicy} className="flex flex-col gap-4">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="execution-default-mode-select">Default Execution Mode</Label>
                      <select
                        id="execution-default-mode-select"
                        data-testid="execution-default-mode-select"
                        value={defaultMode}
                        disabled={isLoading}
                        onChange={(e) => setDefaultMode(e.target.value as ExecutionPlacementMode)}
                        className={SELECT_CLASS}
                      >
                        <option value="local">Local (Host Process / Container)</option>
                        <option value="remote">Remote (Distributed Agent Fleet)</option>
                        <option value="hybrid">Hybrid (Partitioned Sensitive/Heavy)</option>
                      </select>
                      <FieldHint>Where a run starts when no factor forces a placement.</FieldHint>
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="execution-max-cpu-input">Host CPU Cutoff Threshold (%)</Label>
                      <Input
                        id="execution-max-cpu-input"
                        type="number"
                        min="10"
                        max="100"
                        data-testid="execution-max-cpu-input"
                        value={maxCpu}
                        disabled={isLoading}
                        onChange={(e) => setMaxCpu(Number(e.target.value))}
                      />
                      <FieldHint>Above this host load, new work is offloaded.</FieldHint>
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="execution-max-mem-input">Host Memory Threshold (MB)</Label>
                      <Input
                        id="execution-max-mem-input"
                        type="number"
                        min="512"
                        max="131072"
                        step="512"
                        data-testid="execution-max-mem-input"
                        value={maxMem}
                        disabled={isLoading}
                        onChange={(e) => setMaxMem(Number(e.target.value))}
                      />
                      <FieldHint>Resident memory ceiling for local execution.</FieldHint>
                    </div>
                  </div>

                  {/* Guard toggles */}
                  <div className="flex flex-col gap-2">
                    <span className="text-heading">Guards &amp; failover</span>

                    <label className="flex cursor-pointer items-start gap-3 rounded-md border border-border-subtle bg-surface-sunken px-3 py-2 transition-ui hover:border-border">
                      <Checkbox
                        data-testid="execution-strict-privacy-toggle"
                        checked={strictPrivacy}
                        disabled={isLoading}
                        onCheckedChange={(v) => setStrictPrivacy(v === true)}
                        className="mt-0.5"
                      />
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span className="text-md font-semibold text-fg">Strict Privacy Guard</span>
                        <span className="text-xs text-fg-muted">
                          Forces any execution accessing secrets, .env, or credentials to remain strictly on localhost.
                        </span>
                      </span>
                    </label>

                    <label className="flex cursor-pointer items-start gap-3 rounded-md border border-border-subtle bg-surface-sunken px-3 py-2 transition-ui hover:border-border">
                      <Checkbox
                        data-testid="execution-prefer-gpu-toggle"
                        checked={preferGpu}
                        disabled={isLoading}
                        onCheckedChange={(v) => setPreferGpu(v === true)}
                        className="mt-0.5"
                      />
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span className="text-md font-semibold text-fg">Prefer Remote for GPU/Accelerator Workloads</span>
                        <span className="text-xs text-fg-muted">
                          Automatically offload tasks requiring CUDA / PyTorch / TPU to remote cluster runners.
                        </span>
                      </span>
                    </label>

                    <label className="flex cursor-pointer items-start gap-3 rounded-md border border-border-subtle bg-surface-sunken px-3 py-2 transition-ui hover:border-border">
                      <Checkbox
                        data-testid="execution-allow-fallbacks-toggle"
                        checked={allowFallbacks}
                        disabled={isLoading}
                        onCheckedChange={(v) => setAllowFallbacks(v === true)}
                        className="mt-0.5"
                      />
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span className="text-md font-semibold text-fg">Enable Automated Bidirectional Failover</span>
                        <span className="text-xs text-fg-muted">
                          Fallback to local if remote runners disconnect; offload to remote if localhost hits resource limits.
                        </span>
                      </span>
                    </label>
                  </div>
                </form>
              )}
            </TabsContent>

            <TabsContent value="simulator" className="flex flex-col gap-4">
              <form id={simFormId} onSubmit={handleRunSimulation} className="flex flex-col gap-3">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="sim-capabilities-input">Required Capabilities</Label>
                    <Input
                      id="sim-capabilities-input"
                      type="text"
                      data-testid="sim-capabilities-input"
                      value={simCaps}
                      disabled={isSimulating}
                      onChange={(e) => setSimCaps(e.target.value)}
                      placeholder="e.g. terminal:exec, docker"
                    />
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="sim-files-input">Files to Access (Privacy Check)</Label>
                    <Input
                      id="sim-files-input"
                      type="text"
                      data-testid="sim-files-input"
                      value={simFiles}
                      disabled={isSimulating}
                      onChange={(e) => setSimFiles(e.target.value)}
                      placeholder="e.g. .env, src/index.ts"
                    />
                  </div>
                </div>

                <label className="flex w-fit cursor-pointer items-center gap-2 text-sm text-fg-muted">
                  <Checkbox
                    data-testid="sim-interactive-toggle"
                    checked={simInteractive}
                    disabled={isSimulating}
                    onCheckedChange={(v) => setSimInteractive(v === true)}
                  />
                  Interactive Task (Requires Low Latency)
                </label>
              </form>

              {/* Simulation result */}
              {isSimulating && !simulatedDecision ? (
                <div className="rounded-lg border border-border-subtle bg-surface-sunken p-4" aria-busy="true">
                  <SkeletonLines lines={4} />
                </div>
              ) : simulatedDecision ? (
                <div data-testid="sim-result-card" className="flex flex-col gap-3 rounded-lg border border-border bg-surface-raised p-4 animate-fade-in">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm text-fg-muted">Evaluated Placement:</span>
                    <Badge data-testid="sim-result-mode" tone={MODE_TONE[simulatedDecision.actualMode] ?? "neutral"}>
                      {sentenceCase(simulatedDecision.actualMode)}
                    </Badge>
                    {simulatedDecision.fallbackOccurred ? (
                      <Badge data-testid="sim-fallback-badge" tone="warn">
                        <GitBranch /> Fallback Triggered ({simulatedDecision.fallbackReason})
                      </Badge>
                    ) : null}
                  </div>

                  <p data-testid="sim-result-explanation" className="text-md leading-normal text-fg">
                    {simulatedDecision.explanation}
                  </p>

                  {/* 5-Factor breakdown */}
                  <div data-testid="sim-factor-scores" className="flex flex-col gap-3 border-t border-border-subtle pt-3">
                    <h4 className="text-heading">5-Factor Multi-Criteria Evaluation</h4>

                    {renderFactorBar(
                      "Data Privacy & Data Sovereignty",
                      simulatedDecision.evaluation.scores.privacy,
                      simulatedDecision.evaluation.privacyVerdict,
                      "score-privacy"
                    )}

                    {renderFactorBar(
                      "Host & Remote Resource Saturation",
                      simulatedDecision.evaluation.scores.resource,
                      simulatedDecision.evaluation.resourceVerdict,
                      "score-resource"
                    )}

                    {renderFactorBar(
                      "Execution Risk & Isolation",
                      simulatedDecision.evaluation.scores.risk,
                      simulatedDecision.evaluation.riskVerdict,
                      "score-risk",
                      true
                    )}

                    {renderFactorBar(
                      "Network Latency & Interactivity",
                      simulatedDecision.evaluation.scores.latency,
                      simulatedDecision.evaluation.latencyVerdict,
                      "score-latency"
                    )}

                    {renderFactorBar(
                      "Tool & Runner Capability Availability",
                      simulatedDecision.evaluation.scores.toolAvailability,
                      simulatedDecision.evaluation.toolAvailabilityVerdict,
                      "score-tools"
                    )}
                  </div>

                  {simulatedDecision.hybridPlan ? (
                    <div data-testid="sim-hybrid-plan" className="flex flex-col gap-1 rounded-md border border-border-subtle bg-surface-sunken p-3 text-sm">
                      <strong className="text-agent">Hybrid Decomposition Plan:</strong>
                      <div className="text-fg-muted">
                        <strong className="text-success">Local steps:</strong> {simulatedDecision.hybridPlan.localSteps.join(", ")}
                      </div>
                      <div className="text-fg-muted">
                        <strong className="text-info">Remote steps:</strong> {simulatedDecision.hybridPlan.remoteSteps.join(", ")}
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : (
                <EmptyState
                  compact
                  icon={<FlaskConical />}
                  title="No simulation yet"
                  description="Describe the capabilities and files a task needs, then run the simulator to see where the 5-factor engine would place it."
                />
              )}
            </TabsContent>

            <TabsContent value="history">
              <div data-testid="execution-history-list" className="flex flex-col gap-2">
                {isLoading && decisions.length === 0 ? (
                  <SkeletonRows rows={4} />
                ) : decisions.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<History />}
                    title="No placement decisions"
                    description="No placement decisions recorded yet. Run a simulation or execute an agent task!"
                  />
                ) : (
                  <ul className="flex flex-col gap-2" aria-label="Placement decisions">
                    {decisions.map((d) => (
                      <li
                        key={d.id}
                        data-testid={`history-item-${d.id}`}
                        className="flex items-center justify-between gap-3 rounded-md border border-border-subtle bg-surface-raised px-3 py-2 transition-ui hover:bg-surface-hover"
                      >
                        <div className="flex min-w-0 flex-col gap-0.5">
                          <div className="flex min-w-0 items-center gap-2">
                            <Badge tone={MODE_TONE[d.actualMode] ?? "neutral"}>{sentenceCase(d.actualMode)}</Badge>
                            <span className="truncate text-sm text-fg">{d.explanation}</span>
                          </div>
                          <div className="font-mono text-2xs tabular-nums text-fg-subtle">
                            Run: {d.runId} · {new Date(d.createdAt).toLocaleTimeString()}
                          </div>
                        </div>

                        {d.fallbackOccurred ? (
                          <Badge tone="warn" className="shrink-0">
                            <GitBranch /> Fallback
                          </Badge>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </TabsContent>
          </DialogBody>
        </Tabs>

        <DialogFooter>
          <span className="mr-auto inline-flex items-center gap-1.5 text-2xs text-fg-subtle">
            <Cpu className="size-3" aria-hidden="true" />
            Workspace <code className="font-mono">{workspaceId}</code>
          </span>
          <Button variant="ghost" onClick={handleClose}>
            {activeTab === "history" ? "Close" : "Cancel"}
          </Button>
          {activeTab === "policy" ? (
            <Button
              type="submit"
              form={policyFormId}
              variant="primary"
              data-testid="execution-save-policy-btn"
              disabled={isLoading}
              loading={isLoading}
            >
              {isLoading ? null : <Save />}
              {isLoading ? "Saving..." : "Save Placement Policy"}
            </Button>
          ) : null}
          {activeTab === "simulator" ? (
            <Button
              type="submit"
              form={simFormId}
              variant="primary"
              data-testid="sim-run-btn"
              disabled={isSimulating}
              loading={isSimulating}
            >
              {isSimulating ? null : <Play />}
              {isSimulating ? "Evaluating..." : "Simulate Placement"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
