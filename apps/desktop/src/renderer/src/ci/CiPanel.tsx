import React, { useEffect, useState, useMemo } from "react";
import {
  Ban,
  CheckCircle2,
  Clock,
  ExternalLink,
  GitBranch,
  Loader2,
  Plus,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  TriangleAlert,
  Workflow,
  X,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import type { CiProviderType, CiStatus } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Badge, type BadgeProps } from "../components/ui/badge";
import { Input, Label } from "../components/ui/input";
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
import { useCiStore } from "./ciStore";
import { CiLogViewerModal } from "./CiLogViewerModal";

interface CiPanelProps {
  workspaceId: string;
}

type Tone = NonNullable<BadgeProps["tone"]>;

const STATUS_CONFIG: Record<CiStatus, { label: string; tone: Tone; text: string; icon: LucideIcon; spin?: boolean }> = {
  queued: { label: "Queued", tone: "neutral", text: "text-neutral", icon: Clock },
  in_progress: { label: "In Progress", tone: "live", text: "text-live", icon: Loader2, spin: true },
  success: { label: "Success", tone: "success", text: "text-success", icon: CheckCircle2 },
  failure: { label: "Failure", tone: "danger", text: "text-danger", icon: XCircle },
  cancelled: { label: "Cancelled", tone: "neutral", text: "text-neutral", icon: Ban },
  timed_out: { label: "Timed Out", tone: "warn", text: "text-warn", icon: TriangleAlert },
};

/** Native <select> styling (E2E-friendly; mirrors git/GitPanel.tsx branch select). */
const SELECT_CLASS =
  "h-8 w-full rounded-md border border-border bg-surface-sunken px-2.5 text-md text-fg transition-ui outline-none hover:border-border-strong focus:border-border-focus disabled:cursor-not-allowed disabled:opacity-50";

const CHIP_CLASS =
  "inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-1.5 transition-ui outline-none focus-visible:shadow-[var(--focus-ring)]";

const EMPTY_HINT = 'Click "+ Trigger CI Run" above to dispatch a GitHub Actions or GitLab pipeline.';

export function CiPanel({ workspaceId }: CiPanelProps): JSX.Element {
  const {
    runs,
    selectedJobId,
    isLoading,
    isTriggering,
    isLogModalOpen,
    isTriggerModalOpen,
    error,
    successMessage,
    loadRuns,
    trigger,
    cancelRun,
    fetchJobLogs,
    mapToVerification,
    setLogModalOpen,
    setTriggerModalOpen,
    setSelectedJobId,
    clearMessages,
  } = useCiStore();

  const [statusFilter, setStatusFilter] = useState<CiStatus | "all">("all");

  // Trigger form states
  const [triggerProvider, setTriggerProvider] = useState<CiProviderType>("github_actions");
  const [triggerWorkflow, setTriggerWorkflow] = useState("ci.yml");
  const [triggerBranch, setTriggerBranch] = useState("main");

  useEffect(() => {
    if (workspaceId) {
      void loadRuns(workspaceId);
    }
  }, [workspaceId, loadRuns]);

  const filteredRuns = useMemo(() => {
    if (statusFilter === "all") return runs;
    return runs.filter((r) => r.status === statusFilter);
  }, [runs, statusFilter]);

  const handleTriggerSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!triggerWorkflow.trim() || !triggerBranch.trim()) return;

    await trigger(
      workspaceId,
      triggerProvider,
      triggerWorkflow.trim(),
      triggerBranch.trim(),
    );
  };

  const handleViewLogs = (runId: string, jobId: string) => {
    void fetchJobLogs(workspaceId, runId, jobId);
  };

  const handleMapToVerification = async (runId: string) => {
    await mapToVerification(workspaceId, runId);
  };

  return (
    <div data-testid="ci-panel" className="flex h-full min-h-0 flex-col bg-surface-base text-fg">
      {/* Header */}
      <PanelHeader title="Cloud CI Pipelines">
        <Badge tone="outline" className="tabular-nums">
          {runs.length} runs
        </Badge>
      </PanelHeader>

      <div className="flex flex-wrap items-center gap-1.5 border-b border-border-subtle px-3 py-2">
        <Button data-testid="btn-trigger-ci" variant="primary" size="sm" onClick={() => setTriggerModalOpen(true)}>
          <Plus /> Trigger CI Run
        </Button>
        <Button
          data-testid="btn-refresh-ci"
          variant="ghost"
          size="sm"
          className="ml-auto"
          onClick={() => void loadRuns(workspaceId)}
        >
          <RefreshCw className={cn(isLoading && "animate-spin-slow")} /> Refresh
        </Button>
      </div>

      {/* Messages */}
      {error && (
        <div
          role="alert"
          data-testid="ci-error-banner"
          className="flex items-start gap-2 border-b border-danger/30 bg-danger-bg px-3 py-2 text-xs text-danger animate-slide-down"
        >
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <Button variant="ghost" size="icon-sm" className="-my-1 text-danger hover:text-danger" aria-label="Dismiss" onClick={clearMessages}>
            <X />
          </Button>
        </div>
      )}

      {successMessage && (
        <div
          role="status"
          data-testid="ci-success-banner"
          className="flex items-start gap-2 border-b border-success/30 bg-success-bg px-3 py-2 text-xs text-success animate-slide-down"
        >
          <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">{successMessage}</span>
          <Button variant="ghost" size="icon-sm" className="-my-1 text-success hover:text-success" aria-label="Dismiss" onClick={clearMessages}>
            <X />
          </Button>
        </div>
      )}

      {/* Filter Tabs */}
      <div className="flex flex-wrap items-center gap-1 border-b border-border-subtle px-2 py-1 text-xs">
        <button
          type="button"
          aria-pressed={statusFilter === "all"}
          onClick={() => setStatusFilter("all")}
          className={cn(CHIP_CLASS, statusFilter === "all" ? "bg-surface-selected text-fg" : "text-fg-muted hover:bg-surface-hover hover:text-fg")}
        >
          All <span className="tabular-nums text-fg-subtle">({runs.length})</span>
        </button>
        {(["success", "failure", "in_progress", "queued"] as CiStatus[]).map((st) => {
          const cfg = STATUS_CONFIG[st];
          const Icon = cfg.icon;
          const count = runs.filter((r) => r.status === st).length;
          const isActive = statusFilter === st;
          return (
            <button
              key={st}
              type="button"
              aria-pressed={isActive}
              onClick={() => setStatusFilter(st)}
              className={cn(CHIP_CLASS, isActive ? "bg-surface-selected text-fg" : "text-fg-muted hover:bg-surface-hover hover:text-fg")}
            >
              <Icon className={cn("size-3.5", cfg.text)} aria-hidden="true" />
              {cfg.label} <span className="tabular-nums text-fg-subtle">({count})</span>
            </button>
          );
        })}
      </div>

      {/* Runs List */}
      <div className="min-h-0 flex-1 overflow-auto">
        {isLoading && filteredRuns.length === 0 ? (
          <SkeletonRows rows={4} />
        ) : filteredRuns.length === 0 ? (
          <EmptyState
            compact
            icon={<Workflow />}
            title={statusFilter === "all" ? "No CI runs recorded yet." : `No ${STATUS_CONFIG[statusFilter].label.toLowerCase()} runs`}
            description={statusFilter === "all" ? EMPTY_HINT : "No runs match this status filter."}
            action={
              statusFilter === "all" ? (
                <Button variant="primary" size="sm" onClick={() => setTriggerModalOpen(true)}>
                  <Plus /> Trigger CI Run
                </Button>
              ) : (
                <Button variant="ghost" size="sm" onClick={() => setStatusFilter("all")}>
                  Show all
                </Button>
              )
            }
          />
        ) : (
          <ul className="flex flex-col gap-2 p-2" aria-label="CI pipeline runs">
            {filteredRuns.map((run) => {
              const statusCfg = STATUS_CONFIG[run.status] ?? STATUS_CONFIG.queued;
              const StatusIcon = statusCfg.icon;
              const isInProgress = run.status === "in_progress" || run.status === "queued";

              return (
                <li
                  key={run.runId}
                  data-testid={`ci-run-${run.runId}`}
                  className="flex flex-col gap-2 rounded-md border border-border-subtle bg-surface-raised p-3 transition-ui hover:border-border"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone={statusCfg.tone} data-testid={`ci-status-badge-${run.runId}`}>
                      <StatusIcon className={cn(statusCfg.spin && "animate-spin-slow")} aria-hidden="true" />
                      <span>{statusCfg.label}</span>
                    </Badge>
                    <Badge tone={run.provider === "github_actions" ? "info" : "agent"}>
                      {run.provider === "github_actions" ? "GH Actions" : "GitLab CI"}
                    </Badge>
                    <strong className="min-w-0 flex-1 truncate text-sm font-medium text-fg">{run.pipelineName}</strong>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-2xs text-fg-subtle">
                    <span className="inline-flex items-center gap-1">
                      <GitBranch className="size-3" aria-hidden="true" />
                      <span>
                        Branch: <strong className="font-semibold text-fg-muted">{run.branch}</strong>
                      </span>
                    </span>
                    <span>
                      Commit: <code className="text-info">{run.commitSha.slice(0, 7)}</code>
                    </span>
                    {run.triggerActor && <span>Actor: {run.triggerActor}</span>}
                    <span className="tabular-nums">Started: {new Date(run.startedAt).toLocaleTimeString()}</span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {run.htmlUrl && (
                      <Button asChild variant="outline" size="xs">
                        <a href={run.htmlUrl} target="_blank" rel="noreferrer">
                          Cloud View <ExternalLink />
                        </a>
                      </Button>
                    )}

                    {isInProgress && (
                      <Button
                        data-testid={`btn-cancel-run-${run.runId}`}
                        variant="danger"
                        size="xs"
                        onClick={() => void cancelRun(workspaceId, run.runId)}
                      >
                        <X /> Cancel
                      </Button>
                    )}

                    <Button
                      data-testid={`btn-map-verification-${run.runId}`}
                      variant="success"
                      size="xs"
                      className="ml-auto"
                      onClick={() => void handleMapToVerification(run.runId)}
                    >
                      <ShieldCheck /> Map to Verification
                    </Button>
                  </div>

                  {/* Jobs Breakdown */}
                  {run.jobs && run.jobs.length > 0 && (
                    <div className="flex flex-col gap-0.5 rounded-sm border border-border-subtle bg-surface-sunken px-2 py-1.5">
                      <span className="text-label mb-0.5">Workflow Jobs ({run.jobs.length})</span>
                      {run.jobs.map((job) => {
                        const jobCfg = STATUS_CONFIG[job.status] ?? STATUS_CONFIG.queued;
                        const JobIcon = jobCfg.icon;
                        return (
                          <div
                            key={job.jobId}
                            className="flex h-6 items-center gap-1.5 rounded-sm px-1 text-xs transition-ui hover:bg-surface-hover"
                          >
                            <JobIcon
                              className={cn("size-3.5 shrink-0", jobCfg.text, jobCfg.spin && "animate-spin-slow")}
                              aria-label={jobCfg.label}
                            />
                            <span className="min-w-0 flex-1 truncate text-fg">{job.name}</span>
                            <Button
                              data-testid={`btn-view-logs-${job.jobId}`}
                              variant="ghost"
                              size="xs"
                              onClick={() => handleViewLogs(run.runId, job.jobId)}
                            >
                              <ScrollText /> View Logs
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Trigger Modal */}
      <Dialog open={isTriggerModalOpen} onOpenChange={setTriggerModalOpen}>
        <DialogContent size="sm" data-testid="ci-trigger-modal" aria-describedby="ci-trigger-desc">
          <DialogHeader>
            <DialogTitle>Trigger CI Pipeline</DialogTitle>
            <DialogDescription id="ci-trigger-desc">
              Dispatch a remote workflow on the linked repository.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleTriggerSubmit} className="flex min-h-0 flex-1 flex-col">
            <DialogBody className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="ci-trigger-provider-select">Provider</Label>
                <select
                  id="ci-trigger-provider-select"
                  data-testid="ci-trigger-provider-select"
                  className={SELECT_CLASS}
                  value={triggerProvider}
                  onChange={(e) => setTriggerProvider(e.target.value as CiProviderType)}
                >
                  <option value="github_actions">GitHub Actions</option>
                  <option value="gitlab_ci">GitLab CI/CD</option>
                </select>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="ci-trigger-workflow-input">
                  {triggerProvider === "github_actions" ? "Workflow File" : "Pipeline Identifier"}
                </Label>
                <Input
                  id="ci-trigger-workflow-input"
                  type="text"
                  data-testid="ci-trigger-workflow-input"
                  required
                  placeholder={triggerProvider === "github_actions" ? "e.g. ci.yml or build.yml" : "e.g. main"}
                  value={triggerWorkflow}
                  onChange={(e) => setTriggerWorkflow(e.target.value)}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="ci-trigger-branch-input">Target Branch / Ref</Label>
                <Input
                  id="ci-trigger-branch-input"
                  type="text"
                  data-testid="ci-trigger-branch-input"
                  required
                  placeholder="e.g. main or feat/ci-pipelines"
                  value={triggerBranch}
                  onChange={(e) => setTriggerBranch(e.target.value)}
                />
              </div>
            </DialogBody>

            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                data-testid="btn-cancel-trigger-ci"
                onClick={() => setTriggerModalOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" variant="primary" data-testid="btn-submit-trigger-ci" loading={isTriggering}>
                {isTriggering ? "Dispatching…" : "Dispatch Workflow"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Log Modal */}
      {isLogModalOpen && selectedJobId && (
        <CiLogViewerModal
          jobId={selectedJobId}
          onClose={() => {
            setLogModalOpen(false);
            setSelectedJobId(null);
          }}
        />
      )}
    </div>
  );
}
