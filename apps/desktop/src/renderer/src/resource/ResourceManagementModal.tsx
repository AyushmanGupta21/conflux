import React, { useEffect, useState } from "react";
import { Gauge, ListOrdered, ShieldAlert, Save, X, CircleCheck, CircleAlert, Ban, Inbox, Cpu } from "lucide-react";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { EmptyState } from "../components/ui/empty-state";
import { Input, Label, FieldHint } from "../components/ui/input";
import { SkeletonLines, SkeletonRows } from "../components/ui/skeleton";
import { StatusIcon } from "../components/ui/status-indicator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs";
import { useResourceStore } from "./resourceStore";
import { sentenceCase } from "../lib/format";

interface ResourceManagementModalProps {
  workspaceId?: string | undefined;
  onClose?: (() => void) | undefined;
}

type ResourceTab = "budgets" | "queue" | "violations";

const QUEUE_TONE: Record<string, "live" | "warn" | "neutral"> = {
  running: "live",
  queued: "warn",
};

const VIOLATION_TONE: Record<string, "danger" | "warn" | "info"> = {
  terminated: "danger",
  throttled: "warn",
};

interface BudgetField {
  key: string;
  label: string;
  hint: string;
  testId: string;
  min: string;
  max: string;
  step?: string;
  value: number;
  onChange: (value: number) => void;
}

/**
 * Agent Resource Governance & Concurrency Queue (Section 59, TASK-RESOURCE-001..008).
 * 7-dimension budgets · concurrency queue · violations & telemetry.
 * Every data-testid used by resourceManagement.e2e.spec.ts is preserved.
 */
export const ResourceManagementModal: React.FC<ResourceManagementModalProps> = ({
  workspaceId = "default",
  onClose,
}) => {
  const {
    budget,
    queueStatus,
    violations,
    isModalOpen,
    isLoading,
    error,
    successMessage,
    loadBudget,
    updateBudget,
    loadQueueStatus,
    cancelQueuedRun,
    loadViolations,
    setModalOpen,
    clearMessages,
  } = useResourceStore();

  const [activeTab, setActiveTab] = useState<ResourceTab>("budgets");

  // Budget form state
  const [maxCpu, setMaxCpu] = useState(85);
  const [maxMem, setMaxMem] = useState(4096);
  const [maxProcs, setMaxProcs] = useState(5);
  const [maxTools, setMaxTools] = useState(100);
  const [timeoutSec, setTimeoutSec] = useState(300);
  const [maxNet, setMaxNet] = useState(200);
  const [maxDiskMb, setMaxDiskMb] = useState(1024);

  useEffect(() => {
    if (isModalOpen) {
      void loadBudget("workspace", workspaceId);
      void loadQueueStatus(workspaceId);
      void loadViolations(undefined, 25);
    }
  }, [isModalOpen, workspaceId, loadBudget, loadQueueStatus, loadViolations]);

  useEffect(() => {
    if (budget) {
      setMaxCpu(budget.maxCpuPercent);
      setMaxMem(budget.maxMemoryMb);
      setMaxProcs(budget.maxProcesses);
      setMaxTools(budget.maxToolCalls);
      setTimeoutSec(Math.round(budget.runtimeTimeoutMs / 1000));
      setMaxNet(budget.maxNetworkRequests);
      setMaxDiskMb(Math.round(budget.maxDiskWriteBytes / (1024 * 1024)));
    }
  }, [budget]);

  if (!isModalOpen) return null;

  const handleClose = () => {
    clearMessages();
    setModalOpen(false);
    onClose?.();
  };

  const handleSaveBudget = async (e?: React.FormEvent) => {
    if (e && typeof e.preventDefault === "function") {
      e.preventDefault();
    }
    await updateBudget("workspace", workspaceId, {
      maxCpuPercent: Number(maxCpu),
      maxMemoryMb: Number(maxMem),
      maxProcesses: Number(maxProcs),
      maxToolCalls: Number(maxTools),
      runtimeTimeoutMs: Number(timeoutSec) * 1000,
      maxNetworkRequests: Number(maxNet),
      maxDiskWriteBytes: Number(maxDiskMb) * 1024 * 1024,
    });
  };

  const handleCancelQueueItem = async (id: string) => {
    await cancelQueuedRun(id, "Cancelled from Concurrency Queue UI");
  };

  const budgetFields: BudgetField[] = [
    { key: "cpu", label: "CPU Budget Limit (%)", hint: "Warns at 80%, throttles at 100%", testId: "resource-cpu-input", min: "10", max: "100", step: "1", value: maxCpu, onChange: setMaxCpu },
    { key: "memory", label: "Max Resident Memory (MB)", hint: "Proactive termination to prevent OOM", testId: "resource-memory-input", min: "256", max: "131072", step: "1", value: maxMem, onChange: setMaxMem },
    { key: "processes", label: "Max Concurrent Processes", hint: "Anti-fork-bomb subprocess ceiling", testId: "resource-processes-input", min: "1", max: "50", step: "1", value: maxProcs, onChange: setMaxProcs },
    { key: "tool-calls", label: "Max Tool Invocations", hint: "Prevents infinite tool iteration loops", testId: "resource-tool-calls-input", min: "10", max: "1000", step: "1", value: maxTools, onChange: setMaxTools },
    { key: "timeout", label: "Runtime Timeout (Seconds)", hint: "Execution wall-clock timeout", testId: "resource-timeout-input", min: "10", max: "86400", step: "1", value: timeoutSec, onChange: setTimeoutSec },
    { key: "network", label: "Max Network Requests", hint: "Outbound HTTP & API call throttle", testId: "resource-network-input", min: "0", max: "5000", value: maxNet, onChange: setMaxNet },
    { key: "disk", label: "Max Disk Write Volume (MB)", hint: "Prevents disk saturation", testId: "resource-disk-input", min: "10", max: "102400", step: "1", value: maxDiskMb, onChange: setMaxDiskMb },
  ];

  const budgetFormId = "resource-budget-form";

  return (
    <Dialog
      open={isModalOpen}
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
    >
      <DialogContent size="lg" hideClose data-testid="resource-management-modal" aria-describedby="resource-management-desc" className="max-h-[85vh]">
        <DialogHeader>
          <div className="flex items-center gap-2.5">
            <span className="flex size-7 items-center justify-center rounded-md bg-info-bg text-info">
              <Gauge className="size-4" aria-hidden="true" />
            </span>
            <DialogTitle>Agent Resource Governance &amp; Concurrency Queue</DialogTitle>
            <Badge tone="info">P1 Throttling &amp; Queue</Badge>
          </div>
          <DialogDescription id="resource-management-desc">
            Cap what each agent run may consume across seven dimensions, inspect the concurrency queue, and review every throttle or termination the governor applied.
          </DialogDescription>
          <Button
            variant="ghost"
            size="icon-sm"
            className="absolute right-2 top-2"
            data-testid="resource-modal-close-btn"
            aria-label="Close dialog"
            onClick={handleClose}
          >
            <X />
          </Button>
        </DialogHeader>

        <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as ResourceTab)} className="flex min-h-0 flex-1 flex-col">
          <TabsList appearance="line" className="min-h-9 w-full shrink-0 border-b border-border-subtle px-2">
            <TabsTrigger value="budgets" data-testid="tab-budgets">
              <Gauge /> Resource Budgets (7 Dimensions)
            </TabsTrigger>
            <TabsTrigger value="queue" data-testid="tab-queue">
              <ListOrdered /> Concurrency Queue ({queueStatus.queuedRunsCount} Queued / {queueStatus.activeRunsCount} Active)
            </TabsTrigger>
            <TabsTrigger value="violations" data-testid="tab-violations">
              <ShieldAlert /> Violations &amp; Telemetry ({violations.length})
            </TabsTrigger>
          </TabsList>

          {/* Alerts (E2E asserts on the inline banners) */}
          {error ? (
            <div
              data-testid="resource-error-msg"
              role="alert"
              className="mx-4 mt-3 flex items-start gap-2 rounded-md border border-danger/40 bg-danger-bg px-3 py-2 text-xs text-danger animate-fade-in"
            >
              <CircleAlert className="mt-px size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1">{error}</span>
            </div>
          ) : null}
          {successMessage ? (
            <div
              data-testid="resource-success-msg"
              role="status"
              className="mx-4 mt-3 flex items-start gap-2 rounded-md border border-success/40 bg-success-bg px-3 py-2 text-xs text-success animate-fade-in"
            >
              <CircleCheck className="mt-px size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1">{successMessage}</span>
            </div>
          ) : null}

          <DialogBody className="flex flex-col gap-4">
            <TabsContent value="budgets">
              {isLoading && !budget ? (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2" aria-busy="true">
                  <SkeletonLines lines={3} />
                  <SkeletonLines lines={3} />
                  <SkeletonLines lines={3} />
                  <SkeletonLines lines={3} />
                </div>
              ) : (
                <form id={budgetFormId} onSubmit={handleSaveBudget} noValidate className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  {budgetFields.map((field) => (
                    <div key={field.key} className="flex flex-col gap-1.5">
                      <Label htmlFor={field.testId}>{field.label}</Label>
                      <Input
                        id={field.testId}
                        type="number"
                        min={field.min}
                        max={field.max}
                        {...(field.step ? { step: field.step } : {})}
                        data-testid={field.testId}
                        value={field.value}
                        disabled={isLoading}
                        onChange={(e) => field.onChange(Number(e.target.value))}
                      />
                      <FieldHint>{field.hint}</FieldHint>
                    </div>
                  ))}
                </form>
              )}
            </TabsContent>

            <TabsContent value="queue" className="flex flex-col gap-4">
              {/* Queue summary stat tiles */}
              <div className="grid grid-cols-3 gap-3">
                <div className="flex flex-col gap-1 rounded-lg border border-border-subtle bg-surface-raised p-3">
                  <span className="text-heading">Active Runs</span>
                  <div data-testid="queue-active-count" className="flex items-center gap-2 text-xl font-semibold tabular-nums text-fg">
                    <StatusIcon status={queueStatus.activeRunsCount > 0 ? "working" : "idle"} size="sm" label="Active" />
                    {queueStatus.activeRunsCount}
                  </div>
                </div>

                <div className="flex flex-col gap-1 rounded-lg border border-border-subtle bg-surface-raised p-3">
                  <span className="text-heading">Queued Runs</span>
                  <div data-testid="queue-queued-count" className="flex items-center gap-2 text-xl font-semibold tabular-nums text-fg">
                    <StatusIcon status={queueStatus.queuedRunsCount > 0 ? "waiting" : "idle"} size="sm" label="Queued" />
                    {queueStatus.queuedRunsCount}
                  </div>
                </div>

                <div className="flex flex-col gap-1 rounded-lg border border-border-subtle bg-surface-raised p-3">
                  <span className="text-heading">Concurrency Ceiling</span>
                  <div data-testid="queue-max-concurrent" className="flex items-center gap-2 text-xl font-semibold tabular-nums text-fg">
                    <Cpu className="size-3.5 text-info" aria-hidden="true" />
                    {queueStatus.maxConcurrent}
                  </div>
                </div>
              </div>

              {/* Queue items */}
              <div data-testid="queue-items-list" className="flex flex-col gap-2">
                {isLoading && queueStatus.items.length === 0 ? (
                  <SkeletonRows rows={3} />
                ) : queueStatus.items.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<Inbox />}
                    title="Queue is empty"
                    description="Queue is empty. No active or queued agent executions."
                  />
                ) : (
                  <ul className="flex flex-col gap-2" aria-label="Concurrency queue">
                    {queueStatus.items.map((item) => (
                      <li
                        key={item.id}
                        data-testid={`queue-item-${item.id}`}
                        className="flex items-center justify-between gap-3 rounded-md border border-border-subtle bg-surface-raised px-3 py-2 transition-ui hover:bg-surface-hover"
                      >
                        <div className="flex min-w-0 flex-col gap-0.5">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <Badge tone={QUEUE_TONE[item.status] ?? "neutral"}>{sentenceCase(item.status)}</Badge>
                            <span className="truncate text-md font-semibold text-fg">Run: {item.runId}</span>
                            <span className="text-xs text-fg-muted">Priority: {item.priority}</span>
                          </div>
                          <div className="font-mono text-2xs tabular-nums text-fg-subtle">
                            Agent: {item.agentId} · Queued: {new Date(item.queuedAt).toLocaleTimeString()}
                          </div>
                        </div>

                        {item.status === "queued" ? (
                          <Button
                            variant="danger"
                            size="xs"
                            className="shrink-0"
                            data-testid={`cancel-queue-item-${item.id}`}
                            disabled={isLoading}
                            onClick={() => handleCancelQueueItem(item.id)}
                          >
                            <Ban /> Cancel
                          </Button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </TabsContent>

            <TabsContent value="violations">
              <div data-testid="violations-list" className="flex flex-col gap-2">
                {isLoading && violations.length === 0 ? (
                  <SkeletonRows rows={3} />
                ) : violations.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<CircleCheck />}
                    title="No violations"
                    description="All agent executions operating within configured resource parameters. No violations recorded."
                  />
                ) : (
                  <ul className="flex flex-col gap-2" aria-label="Resource violations">
                    {violations.map((v) => (
                      <li
                        key={v.id}
                        data-testid={`violation-item-${v.id}`}
                        className="flex items-center justify-between gap-3 rounded-md border border-border-subtle bg-surface-raised px-3 py-2 transition-ui hover:bg-surface-hover"
                      >
                        <div className="flex min-w-0 flex-col gap-0.5">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <Badge tone={VIOLATION_TONE[v.action] ?? "info"}>
                              <ShieldAlert /> {sentenceCase(v.action)}
                            </Badge>
                            <span className="text-xs font-semibold text-fg">{v.resourceType}</span>
                            <span className="truncate text-sm text-fg-muted">{v.message}</span>
                          </div>
                          <div className="font-mono text-2xs tabular-nums text-fg-subtle">
                            Run: {v.runId} · Limit: {v.limit} · Actual: {v.actual} · {new Date(v.timestamp).toLocaleTimeString()}
                          </div>
                        </div>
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
            Workspace <code className="font-mono">{workspaceId}</code>
          </span>
          <Button variant="ghost" onClick={handleClose}>
            {activeTab === "budgets" ? "Cancel" : "Close"}
          </Button>
          {activeTab === "budgets" ? (
            <Button
              type="submit"
              form={budgetFormId}
              variant="primary"
              data-testid="resource-save-budget-btn"
              disabled={isLoading}
              loading={isLoading}
              onClick={handleSaveBudget}
            >
              {isLoading ? null : <Save />}
              {isLoading ? "Saving..." : "Save Resource Budgets"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
