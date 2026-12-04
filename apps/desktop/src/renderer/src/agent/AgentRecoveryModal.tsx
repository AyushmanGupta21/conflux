import React, { useEffect, useState } from "react";
import {
  LifeBuoy,
  History,
  PlugZap,
  Skull,
  X,
  TriangleAlert,
  CheckCircle2,
  RotateCcw,
  Play,
  Flag,
  Search,
  Sparkles,
} from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { Input, Label } from "../components/ui/input";
import { EmptyState } from "../components/ui/empty-state";
import { SkeletonRows } from "../components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { useRecoveryStore } from "./recoveryStore";
import { sentenceCase } from "../lib/format";

interface AgentRecoveryModalProps {
  workspaceId?: string | undefined;
  activeRunId?: string | undefined;
  onClose?: (() => void) | undefined;
}

const PROCESS_TONE: Record<string, "success" | "danger" | "live"> = {
  reaped: "success",
  orphaned: "danger",
  tracked: "live",
};

/**
 * Agent State Recovery & Fault Tolerance (Section 60): checkpoints timeline with
 * 1-click resume, interrupted-run reconnect, and orphan process reaping.
 */
export const AgentRecoveryModal: React.FC<AgentRecoveryModalProps> = ({
  workspaceId = "default",
  activeRunId,
  onClose,
}) => {
  const {
    checkpoints,
    orphanProcesses,
    recoveryStatus,
    selectedRunId,
    isModalOpen,
    isLoading,
    error,
    successMessage,
    loadCheckpoints,
    loadOrphanProcesses,
    loadRecoveryStatus,
    resumeFromCheckpoint,
    resumeInterruptedRun,
    reapOrphans,
    setSelectedRunId,
    setModalOpen,
    clearMessages,
  } = useRecoveryStore();

  const [activeTab, setActiveTab] = useState<"checkpoints" | "interrupted" | "orphans">("checkpoints");
  const [targetRunId, setTargetRunId] = useState(activeRunId ?? selectedRunId ?? "default-run");

  useEffect(() => {
    if (activeRunId) {
      setTargetRunId(activeRunId);
      setSelectedRunId(activeRunId);
    }
  }, [activeRunId, setSelectedRunId]);

  useEffect(() => {
    if (isModalOpen) {
      if (targetRunId) {
        void loadCheckpoints(targetRunId);
      }
      void loadOrphanProcesses();
      void loadRecoveryStatus(workspaceId);
    }
  }, [isModalOpen, targetRunId, workspaceId, loadCheckpoints, loadOrphanProcesses, loadRecoveryStatus]);

  if (!isModalOpen) return null;

  const handleClose = () => {
    clearMessages();
    setModalOpen(false);
    onClose?.();
  };

  const handleResumeCheckpoint = async (checkpointId: string) => {
    await resumeFromCheckpoint(targetRunId, checkpointId);
  };

  const handleResumeInterrupted = async (runIdToResume: string) => {
    await resumeInterruptedRun(runIdToResume);
  };

  const handleReapAllOrphans = async () => {
    await reapOrphans();
  };

  const trackedCount = orphanProcesses.filter((p) => p.status === "tracked").length;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
    >
      <DialogContent data-testid="agent-recovery-modal" size="lg" hideClose aria-describedby="agent-recovery-desc">
        <DialogHeader className="flex-row items-start gap-3 pr-4">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-surface-raised text-agent">
            <LifeBuoy className="size-4" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <DialogTitle>Agent State Recovery &amp; Fault Tolerance</DialogTitle>
              <Badge tone="info">P1 Checkpoints &amp; Reconnect</Badge>
            </div>
            <DialogDescription id="agent-recovery-desc">
              Resume agent runs from recorded checkpoints, reconnect interrupted runs, and clean up orphaned processes.
            </DialogDescription>
          </div>
          <Button
            data-testid="recovery-modal-close-btn"
            variant="ghost"
            size="icon-sm"
            aria-label="Close"
            className="shrink-0"
            onClick={handleClose}
          >
            <X />
          </Button>
        </DialogHeader>

        <Tabs
          value={activeTab}
          onValueChange={(value) => setActiveTab(value as "checkpoints" | "interrupted" | "orphans")}
          className="flex min-h-0 flex-1 flex-col"
        >
          <TabsList appearance="line" className="min-h-9 shrink-0 border-b border-border-subtle px-2">
            <TabsTrigger value="checkpoints" data-testid="tab-checkpoints">
              <History className="size-3.5" aria-hidden="true" />
              Checkpoints ({checkpoints.length})
            </TabsTrigger>
            <TabsTrigger value="interrupted" data-testid="tab-interrupted">
              <PlugZap className="size-3.5" aria-hidden="true" />
              Interrupted Runs ({recoveryStatus.interruptedRunsCount})
            </TabsTrigger>
            <TabsTrigger value="orphans" data-testid="tab-orphans">
              <Skull className="size-3.5" aria-hidden="true" />
              Orphan Processes ({trackedCount})
            </TabsTrigger>
          </TabsList>

          {/* Alerts: E2E asserts on these inline banners, so they stay inline (tokens only). */}
          {error || successMessage ? (
            <div className="flex flex-col gap-2 px-4 pt-3">
              {error ? (
                <p
                  data-testid="recovery-error-msg"
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-danger/40 bg-danger-bg px-2.5 py-2 text-xs text-danger animate-fade-in"
                >
                  <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden="true" />
                  <span>{error}</span>
                </p>
              ) : null}
              {successMessage ? (
                <p
                  data-testid="recovery-success-msg"
                  role="status"
                  className="flex items-start gap-2 rounded-md border border-success/40 bg-success-bg px-2.5 py-2 text-xs text-success animate-fade-in"
                >
                  <CheckCircle2 className="mt-px size-3.5 shrink-0" aria-hidden="true" />
                  <span>{successMessage}</span>
                </p>
              ) : null}
            </div>
          ) : null}

          <DialogBody>
            <TabsContent value="checkpoints" className="flex flex-col gap-3">
              {/* Target run selector */}
              <div className="flex flex-wrap items-end gap-2">
                <div className="flex flex-col gap-1">
                  <Label htmlFor="recovery-run-id-input">Run ID:</Label>
                  <Input
                    id="recovery-run-id-input"
                    type="text"
                    size="sm"
                    data-testid="recovery-run-id-input"
                    value={targetRunId}
                    onChange={(e) => setTargetRunId(e.target.value)}
                    className="w-[240px] font-mono"
                    leading={<Search />}
                  />
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="recovery-fetch-checkpoints-btn"
                  onClick={() => void loadCheckpoints(targetRunId)}
                  disabled={isLoading}
                >
                  <History /> Load Checkpoints
                </Button>
              </div>

              {/* Checkpoints timeline */}
              <div data-testid="checkpoints-timeline" className="flex flex-col gap-2">
                {isLoading && checkpoints.length === 0 ? (
                  <SkeletonRows rows={4} />
                ) : checkpoints.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<Flag />}
                    title="No checkpoints"
                    description="No checkpoints recorded for this agent run yet. Checkpoints are automatically captured around tool executions and file modifications."
                  />
                ) : (
                  <ol className="relative flex flex-col gap-2 border-l border-border-subtle pl-4" aria-label="Checkpoints">
                    {checkpoints.map((cp) => (
                      <li
                        key={cp.id}
                        data-testid={`checkpoint-item-${cp.id}`}
                        className="relative flex items-center justify-between gap-3 rounded-md border border-border bg-surface-raised px-3 py-2.5 transition-ui hover:border-border-strong"
                      >
                        <span
                          className="absolute -left-[21px] top-1/2 size-2.5 -translate-y-1/2 rounded-pill border-2 border-surface-floating bg-info"
                          aria-hidden="true"
                        />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-md font-semibold text-info">Step {cp.stepIndex}</span>
                            <Badge tone="outline" className="font-mono normal-case tracking-normal">
                              {cp.checkpointType}
                            </Badge>
                          </div>
                          <div className="mt-0.5 font-mono text-2xs tabular-nums text-fg-subtle">
                            ID: {cp.id.slice(0, 8)} &bull; {new Date(cp.createdAt).toLocaleTimeString()}
                          </div>
                        </div>
                        <Button
                          variant="primary"
                          size="sm"
                          className="shrink-0"
                          data-testid={`btn-resume-checkpoint-${cp.id}`}
                          onClick={() => void handleResumeCheckpoint(cp.id)}
                          disabled={isLoading}
                        >
                          <RotateCcw /> Resume From Here
                        </Button>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            </TabsContent>

            <TabsContent value="interrupted" className="flex flex-col gap-3">
              <p className="text-sm text-fg-muted">
                Interrupted runs detect agent runs that were halted unexpectedly by app shutdown, crashes, or connection
                loss. You can resume them from their latest recorded checkpoint.
              </p>

              <div data-testid="interrupted-runs-list" className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-surface-raised px-3 py-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-md font-semibold text-fg">
                      <PlugZap className="size-4 shrink-0 text-info" aria-hidden="true" />
                      <span className="truncate">Target Run: {targetRunId}</span>
                    </div>
                    <div className="mt-0.5 text-xs text-fg-subtle">
                      Ready to resume from the latest checkpoint
                    </div>
                  </div>
                  <Button
                    variant="success"
                    size="sm"
                    className="shrink-0"
                    data-testid="btn-resume-interrupted"
                    onClick={() => void handleResumeInterrupted(targetRunId)}
                    disabled={isLoading}
                  >
                    <Play /> Resume Execution
                  </Button>
                </div>
              </div>
            </TabsContent>

            <TabsContent value="orphans" className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm text-fg-muted">Processes started by agents that are still running.</p>
                <Button
                  variant="danger"
                  size="sm"
                  className="ml-auto shrink-0"
                  data-testid="btn-reap-all-orphans"
                  onClick={() => void handleReapAllOrphans()}
                  disabled={isLoading}
                >
                  <Skull /> Reap All Orphans
                </Button>
              </div>

              <div data-testid="orphan-processes-list" className="flex flex-col gap-1.5">
                {orphanProcesses.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<Sparkles />}
                    title="System clean"
                    description="No orphaned subprocesses detected. System is clean."
                  />
                ) : (
                  <ul className="flex flex-col gap-1.5" aria-label="Tracked processes">
                    {orphanProcesses.map((p) => (
                      <li
                        key={p.pid}
                        data-testid={`orphan-proc-${p.pid}`}
                        className={cn(
                          "flex items-center justify-between gap-3 rounded-md border border-border bg-surface-raised px-3 py-2 text-sm transition-ui hover:border-border-strong",
                          p.status === "reaped" && "opacity-70",
                        )}
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
                          <span className="font-mono font-semibold tabular-nums text-fg">PID: {p.pid}</span>
                          <span className="truncate font-mono text-xs text-fg-subtle" title={p.command}>
                            Command: {p.command}
                          </span>
                        </div>
                        <Badge tone={PROCESS_TONE[p.status] ?? "danger"} className="shrink-0">
                          {sentenceCase(p.status)}
                        </Badge>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </TabsContent>
          </DialogBody>
        </Tabs>

        <DialogFooter className="justify-between">
          <span className="font-mono text-2xs tabular-nums text-fg-subtle">
            {recoveryStatus.totalCheckpointsCount} checkpoint(s) · {recoveryStatus.interruptedRunsCount} interrupted ·{" "}
            {recoveryStatus.orphanProcessesCount} orphan(s)
          </span>
          <Button variant="ghost" size="sm" onClick={handleClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
