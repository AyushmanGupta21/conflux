import * as React from "react";
import { useState } from "react";
import { CircleX, TriangleAlert, Info, Play, PenLine, Database, ShieldCheck, ShieldX, CircleAlert } from "lucide-react";
import type { DiagnosticEntry, VerificationStatus } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { Textarea } from "../components/ui/input";
import { EmptyState } from "../components/ui/empty-state";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { useVerificationStore } from "./verificationStore";
import { useEditorStore } from "../editor/editorStore";
import { fileIconFor } from "../workbench/fileIcons";

const SEVERITY_ORDER: Record<DiagnosticEntry["severity"], number> = { error: 0, warning: 1, hint: 2 };

const SEVERITY_SPEC: Record<DiagnosticEntry["severity"], { icon: React.ElementType; tone: string; label: string }> = {
  error: { icon: CircleX, tone: "text-danger", label: "Error" },
  warning: { icon: TriangleAlert, tone: "text-warn", label: "Warning" },
  hint: { icon: Info, tone: "text-info", label: "Hint" },
};

const STATUS_TONE: Record<VerificationStatus, "success" | "info" | "danger" | "warn" | "agent" | "neutral"> = {
  passed: "success",
  cached: "info",
  failed: "danger",
  blocked: "warn",
  timed_out: "warn",
  running: "agent",
  stale: "neutral",
  unknown: "neutral",
};

/**
 * Problems (docs/desktop.md "Problems Panel", docs/ui-ux.md §135-§139): pipeline
 * controls, stage chips, signed human review evidence, and diagnostics grouped by
 * severity. Each diagnostic opens its file.
 */
export const ProblemsPanel: React.FC = () => {
  const { latestJob, graphJobs, evidenceList, cacheStats, isRunning, runPipeline, recordHumanReview } = useVerificationStore();
  const openFile = useEditorStore((state) => state.openFile);
  const [isReviewModalOpen, setIsReviewModalOpen] = useState(false);
  const [reviewNotes, setReviewNotes] = useState("");
  const [filter, setFilter] = useState<"all" | DiagnosticEntry["severity"]>("all");

  const diagnostics = latestJob?.diagnostics ?? [];
  const sorted = [...diagnostics].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const visible = filter === "all" ? sorted : sorted.filter((d) => d.severity === filter);
  const counts = {
    error: diagnostics.filter((d) => d.severity === "error").length,
    warning: diagnostics.filter((d) => d.severity === "warning").length,
    hint: diagnostics.filter((d) => d.severity === "hint").length,
  };

  const handleReviewSubmit = async (decision: "approved" | "rejected"): Promise<void> => {
    await recordHumanReview(decision, reviewNotes.trim() || `Human verification ${decision}`);
    setReviewNotes("");
    setIsReviewModalOpen(false);
  };

  return (
    <div data-testid="verification-problems-panel" className="problems-panel flex h-full min-h-0 flex-col bg-surface-base text-fg">
      {/* Pipeline actions */}
      <div className="flex flex-col gap-2 border-b border-border-subtle px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" data-testid="run-pipeline-btn" onClick={() => void runPipeline()} disabled={isRunning} loading={isRunning}>
            <Play /> {isRunning ? "Running pipeline…" : "Run pipeline"}
          </Button>
          <Button variant="secondary" size="sm" data-testid="record-review-btn" onClick={() => setIsReviewModalOpen(true)} disabled={isRunning}>
            <PenLine /> Human review
          </Button>
          {cacheStats ? (
            <span data-testid="verification-cache-stats" className="ml-auto inline-flex items-center gap-1 text-2xs text-fg-subtle">
              <Database className="size-3" aria-hidden="true" />
              Cache <span className="text-info">{cacheStats.hitCount} hits</span> · {cacheStats.savedMs}ms saved
            </span>
          ) : null}
        </div>

        {graphJobs.length > 0 ? (
          <div data-testid="pipeline-graph-view" className="flex flex-wrap items-center gap-1.5">
            <span className="text-label">Stages</span>
            {graphJobs.map((job) => (
              <Badge key={job.jobId} data-testid={`pipeline-stage-${job.taskType}`} tone={STATUS_TONE[job.status] ?? "neutral"}>
                {job.taskType}
                <span className="opacity-70">· {job.status}</span>
              </Badge>
            ))}
          </div>
        ) : null}
      </div>

      {/* Signed review evidence */}
      {evidenceList.length > 0 ? (
        <div data-testid="human-evidence-section" className="flex flex-col gap-1 border-b border-border-subtle px-3 py-2">
          <span className="text-label">Signed review evidence ({evidenceList.length})</span>
          <div className="flex gap-1.5 overflow-x-auto">
            {evidenceList.slice(0, 3).map((ev) => (
              <span
                key={ev.evidenceId}
                data-testid={`evidence-item-${ev.evidenceId}`}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 rounded-sm border px-1.5 py-0.5 text-xs",
                  ev.decision === "approved" ? "border-success/40 bg-success-bg text-success" : "border-danger/40 bg-danger-bg text-danger",
                )}
              >
                {ev.decision === "approved" ? <ShieldCheck className="size-3" aria-hidden="true" /> : <ShieldX className="size-3" aria-hidden="true" />}
                <span className="font-semibold uppercase">{ev.decision}</span>
                <span className="max-w-[240px] truncate text-fg-muted">{ev.notes}</span>
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {/* Summary / filters */}
      <div className="flex items-center gap-1 border-b border-border-subtle px-2 py-1 text-xs">
        {(["all", "error", "warning", "hint"] as const).map((key) => {
          const isActive = filter === key;
          const count = key === "all" ? diagnostics.length : counts[key];
          const Icon = key === "all" ? CircleAlert : SEVERITY_SPEC[key].icon;
          return (
            <button
              key={key}
              type="button"
              aria-pressed={isActive}
              onClick={() => setFilter(key)}
              className={cn(
                "inline-flex h-6 items-center gap-1 rounded-sm px-1.5 transition-ui outline-none focus-visible:shadow-[var(--focus-ring)]",
                isActive ? "bg-surface-selected text-fg" : "text-fg-muted hover:bg-surface-hover hover:text-fg",
              )}
            >
              <Icon className={cn("size-3.5", key !== "all" && SEVERITY_SPEC[key].tone)} aria-hidden="true" />
              <span className="capitalize">{key === "all" ? "All" : `${key}s`}</span>
              <span className="tabular-nums text-fg-subtle">{count}</span>
            </button>
          );
        })}
        {latestJob ? (
          <span className="ml-auto inline-flex items-center gap-1.5 text-2xs text-fg-subtle">
            Latest <Badge tone={STATUS_TONE[latestJob.status] ?? "neutral"}>{latestJob.taskType} · {latestJob.status}</Badge>
          </span>
        ) : null}
      </div>

      {/* Diagnostics */}
      <div className="min-h-0 flex-1 overflow-auto">
        {visible.length === 0 ? (
          <EmptyState
            compact
            icon={latestJob?.status === "failed" ? <TriangleAlert /> : <ShieldCheck />}
            tone={latestJob?.status === "failed" && diagnostics.length === 0 ? "warn" : "neutral"}
            title={!latestJob ? "No verification yet" : latestJob.status === "failed" && diagnostics.length === 0 ? "Run failed" : "No problems"}
            description={
              !latestJob
                ? "Run a check or the pipeline to collect diagnostics."
                : latestJob.status === "failed" && diagnostics.length === 0
                  ? "The last run failed, but its output did not match a known diagnostic format. Open the Verification tab for raw output."
                  : filter !== "all"
                    ? `No ${filter}s in the last run.`
                    : "The last verification run reported no diagnostics."
            }
          />
        ) : (
          <ul className="py-1" aria-label="Diagnostics">
            {visible.map((diagnostic, idx) => {
              const spec = SEVERITY_SPEC[diagnostic.severity];
              const Icon = spec.icon;
              const fileName = diagnostic.relativePath.split("/").pop() ?? diagnostic.relativePath;
              const FileIcon = fileIconFor(fileName).icon;
              return (
                <li key={`${diagnostic.relativePath}-${diagnostic.line}-${diagnostic.column}-${idx}`}>
                  <button
                    type="button"
                    data-testid="problem-item"
                    onClick={() => openFile(diagnostic.relativePath)}
                    className="flex w-full items-start gap-2 px-3 py-1.5 text-left text-sm transition-ui hover:bg-surface-hover outline-none focus-visible:shadow-[inset_var(--focus-ring)]"
                  >
                    <Icon className={cn("mt-0.5 size-3.5 shrink-0", spec.tone)} aria-label={spec.label} />
                    <span className="min-w-0 flex-1">
                      <span className="block text-fg">{diagnostic.message}</span>
                      <span className="mt-0.5 flex items-center gap-1 font-mono text-2xs text-fg-subtle">
                        <FileIcon className="size-3" aria-hidden="true" />
                        <span className="truncate">
                          {diagnostic.relativePath}:{diagnostic.line}:{diagnostic.column}
                        </span>
                        <span className="opacity-60">· {diagnostic.source}</span>
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <Dialog open={isReviewModalOpen} onOpenChange={setIsReviewModalOpen}>
        <DialogContent size="md" data-testid="human-review-modal" aria-describedby="human-review-desc">
          <DialogHeader>
            <DialogTitle>Sign verification review</DialogTitle>
            <DialogDescription id="human-review-desc">
              Records a formal human verification decision, stored locally and linked into the change provenance trail.
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <Textarea
              data-testid="review-notes-input"
              rows={4}
              placeholder="Review comments, evidence rationale, or inspection notes…"
              value={reviewNotes}
              onChange={(e) => setReviewNotes(e.target.value)}
            />
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setIsReviewModalOpen(false)}>
              Cancel
            </Button>
            <Button variant="danger" data-testid="review-reject-btn" onClick={() => void handleReviewSubmit("rejected")}>
              <ShieldX /> Reject changes
            </Button>
            <Button variant="success" data-testid="review-approve-btn" onClick={() => void handleReviewSubmit("approved")}>
              <ShieldCheck /> Sign &amp; approve
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};
