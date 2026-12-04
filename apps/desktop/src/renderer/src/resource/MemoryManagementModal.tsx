import React, { useEffect, useState, useCallback } from "react";
import { Zap, CircleCheck, CircleAlert, TriangleAlert, Loader2, Circle, Save, FileText } from "lucide-react";
import type { MemoryLimitStatus, SearchIndexingStatus } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Input, Label } from "../components/ui/input";
import { Progress } from "../components/ui/progress";
import { Skeleton } from "../components/ui/skeleton";

interface MemoryManagementModalProps {
  isOpen: boolean;
  onClose: () => void;
  workspaceId?: string | undefined;
}

const FORM_ID = "memory-limits-form";

/**
 * Memory Limits & Indexing Scheduler (Section 67, TASK-LARGEREPO-003/007).
 * Live heap / cache diagnostics, background indexing queue status, and the
 * configurable memory ceilings. largeRepoMonorepo.e2e.spec.ts asserts on the
 * dialog role, the diagnostic labels, a single submit button, the success text
 * and a close button whose literal text is "×" — all preserved here. Focus
 * trapping, Escape-to-dismiss and focus restore are handled by the Radix Dialog.
 */
export const MemoryManagementModal: React.FC<MemoryManagementModalProps> = ({
  isOpen,
  onClose,
  workspaceId,
}) => {
  const [status, setStatus] = useState<MemoryLimitStatus | null>(null);
  const [indexingStatus, setIndexingStatus] = useState<SearchIndexingStatus | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  // Form states
  const [maxFiles, setMaxFiles] = useState(1000);
  const [maxCommits, setMaxCommits] = useState(500);
  const [maxIndexNodes, setMaxIndexNodes] = useState(50000);
  const [maxHeapMb, setMaxHeapMb] = useState(512);

  const refresh = useCallback(async () => {
    setIsLoading(true);
    try {
      const [memRes, idxRes] = await Promise.all([
        window.conflux.workspace.getMemoryLimits(),
        window.conflux.search.getIndexingStatus({ workspaceId }),
      ]);
      if (memRes.ok) {
        setStatus(memRes.data.status);
        setMaxFiles(memRes.data.status.config.maxCachedFiles);
        setMaxCommits(memRes.data.status.config.maxCachedCommits);
        setMaxIndexNodes(memRes.data.status.config.maxSearchIndexNodes);
        setMaxHeapMb(memRes.data.status.config.maxHeapLimitMb);
      }
      if (idxRes.ok) {
        setIndexingStatus(idxRes.data.status);
      }
    } finally {
      setIsLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    if (isOpen) {
      void refresh();
      const timer = setInterval(() => {
        void refresh();
      }, 3000);
      return () => clearInterval(timer);
    }
  }, [isOpen, refresh]);

  if (!isOpen) return null;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setMessage(null);
    try {
      const res = await window.conflux.workspace.configureMemoryLimits({
        maxCachedFiles: maxFiles,
        maxCachedCommits: maxCommits,
        maxSearchIndexNodes: maxIndexNodes,
        maxHeapLimitMb: maxHeapMb,
      });
      if (res.ok) {
        setStatus(res.data.status);
        setMessage("Memory limits successfully updated.");
      } else {
        setMessage(`Error: ${res.error.message}`);
      }
    } finally {
      setIsLoading(false);
    }
  };

  const isError = !!message && message.startsWith("Error");
  const heapPercent =
    status && status.config.maxHeapLimitMb > 0
      ? Math.min(100, Math.round((status.currentHeapUsageMb / status.config.maxHeapLimitMb) * 100))
      : null;
  const heapTone: "success" | "warn" | "danger" =
    status?.isPressureActive || (heapPercent ?? 0) >= 90 ? "danger" : (heapPercent ?? 0) >= 70 ? "warn" : "success";

  /** Diagnostic value: real number, shimmer while first load is in flight, or an em dash. */
  const value = (text: string | null) =>
    text !== null ? (
      <strong className="font-semibold tabular-nums text-fg">{text}</strong>
    ) : isLoading ? (
      <Skeleton className="inline-block h-3 w-12 align-middle" />
    ) : (
      <strong className="font-semibold text-fg-subtle">—</strong>
    );

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent size="md" hideClose aria-labelledby="memory-modal-title" aria-describedby="memory-modal-desc" className="w-[560px]">
        <DialogHeader>
          <div className="flex items-center gap-2.5">
            <span className="flex size-7 items-center justify-center rounded-md bg-warn-bg text-warn">
              <Zap className="size-4" aria-hidden="true" />
            </span>
            <DialogTitle id="memory-modal-title">Memory Limits &amp; Indexing Scheduler</DialogTitle>
          </div>
          <DialogDescription id="memory-modal-desc">
            Live heap and cache diagnostics for this workspace, plus the ceilings that keep large repositories responsive.
          </DialogDescription>
          {/* Literal "×" text is asserted by the E2E suite (button:has-text('×')). */}
          <Button
            variant="ghost"
            size="icon-sm"
            className="absolute right-2 top-2 text-lg leading-none"
            aria-label="Close Memory Limits dialog"
            onClick={onClose}
          >
            ×
          </Button>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-4">
          {/* Live diagnostics */}
          <section
            className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-surface-raised p-3"
            aria-label="Live diagnostics"
            aria-busy={isLoading && !status}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-heading">Live diagnostics</span>
              <span className="inline-flex items-center gap-1.5 text-2xs text-fg-subtle">
                <Circle className={cn("size-2 fill-current", isLoading ? "text-live animate-pulse-soft" : "text-success")} aria-hidden="true" />
                {isLoading ? "Refreshing" : "Polling every 3s"}
              </span>
            </div>

            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-md">
              <div className="flex items-baseline gap-1.5">
                <dt className="text-fg-muted">Current Heap: </dt>
                <dd>{value(status ? `${status.currentHeapUsageMb} MB` : null)}</dd>
              </div>
              <div className="flex items-baseline gap-1.5">
                <dt className="text-fg-muted">Heap Ceiling: </dt>
                <dd>{value(status ? `${status.config.maxHeapLimitMb} MB` : null)}</dd>
              </div>
              <div className="flex items-center gap-1.5">
                <dt className="text-fg-muted">Memory Pressure: </dt>
                <dd>
                  {status ? (
                    <span className={cn("inline-flex items-center gap-1 font-semibold", status.isPressureActive ? "text-danger" : "text-success")}>
                      {status.isPressureActive ? (
                        <TriangleAlert className="size-3.5" aria-hidden="true" />
                      ) : (
                        <CircleCheck className="size-3.5" aria-hidden="true" />
                      )}
                      {status.isPressureActive ? "Active (Trimming)" : "Normal"}
                    </span>
                  ) : (
                    value(null)
                  )}
                </dd>
              </div>
              <div className="flex items-baseline gap-1.5">
                <dt className="text-fg-muted">Cached Files: </dt>
                <dd>{value(status ? `${status.cachedFilesCount} / ${status.config.maxCachedFiles}` : null)}</dd>
              </div>
              <div className="flex items-baseline gap-1.5">
                <dt className="text-fg-muted">Cached Commits: </dt>
                <dd>{value(status ? `${status.cachedCommitsCount} / ${status.config.maxCachedCommits}` : null)}</dd>
              </div>
              <div className="flex items-baseline gap-1.5">
                <dt className="text-fg-muted">Search Nodes: </dt>
                <dd>{value(status ? `${status.searchIndexNodesCount} / ${status.config.maxSearchIndexNodes}` : null)}</dd>
              </div>
            </dl>

            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between text-2xs text-fg-subtle">
                <span>Heap usage against ceiling</span>
                <span className="tabular-nums">{heapPercent !== null ? `${heapPercent}%` : "—"}</span>
              </div>
              <Progress value={heapPercent} tone={heapTone} indeterminate={heapPercent === null} aria-label="Heap usage" />
            </div>
          </section>

          {/* Indexing scheduler */}
          {indexingStatus ? (
            <section className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-surface-raised p-3 text-sm" aria-label="Indexing scheduler">
              <div className="flex items-center justify-between gap-2">
                <span className="text-fg-muted">Indexing Engine:</span>
                <span className={cn("inline-flex items-center gap-1.5 font-semibold", indexingStatus.isIndexing ? "text-info" : "text-fg-muted")}>
                  {indexingStatus.isIndexing ? (
                    <Loader2 className="size-3.5 animate-spin-slow" aria-hidden="true" />
                  ) : (
                    <Circle className="size-3 fill-current opacity-60" aria-hidden="true" />
                  )}
                  {indexingStatus.isIndexing ? "Indexing Background Queues…" : "Idle"}
                </span>
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-muted">
                <span>
                  High (Active): <strong className="tabular-nums text-fg">{indexingStatus.highPriorityQueued}</strong>
                </span>
                <span>
                  Medium: <strong className="tabular-nums text-fg">{indexingStatus.mediumPriorityQueued}</strong>
                </span>
                <span>
                  Low (Deep): <strong className="tabular-nums text-fg">{indexingStatus.lowPriorityQueued}</strong>
                </span>
                <span>
                  Indexed: <strong className="tabular-nums text-fg">{indexingStatus.totalIndexed}</strong>
                </span>
              </div>
              {indexingStatus.activeFile ? (
                <div className="flex min-w-0 items-center gap-1.5 font-mono text-2xs text-fg-subtle">
                  <FileText className="size-3 shrink-0" aria-hidden="true" />
                  <span className="truncate">Active: {indexingStatus.activeFile}</span>
                </div>
              ) : null}
            </section>
          ) : null}

          {/* Inline result banner (E2E asserts on the success text) */}
          {message ? (
            <div
              role={isError ? "alert" : "status"}
              className={cn(
                "flex items-start gap-2 rounded-md border px-3 py-2 text-xs animate-fade-in",
                isError ? "border-danger/40 bg-danger-bg text-danger" : "border-success/40 bg-success-bg text-success",
              )}
            >
              {isError ? (
                <CircleAlert className="mt-px size-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <CircleCheck className="mt-px size-3.5 shrink-0" aria-hidden="true" />
              )}
              <span className="min-w-0 flex-1">{message}</span>
            </div>
          ) : null}

          {/* Configuration form */}
          <form id={FORM_ID} onSubmit={handleSave} className="flex flex-col gap-3">
            <span className="text-heading">Limits</span>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="memory-max-files">Max Cached Files</Label>
                <Input
                  id="memory-max-files"
                  type="number"
                  min={50}
                  max={10000}
                  value={maxFiles}
                  disabled={isLoading}
                  onChange={(e) => setMaxFiles(Number(e.target.value))}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="memory-max-commits">Max Cached Commits</Label>
                <Input
                  id="memory-max-commits"
                  type="number"
                  min={20}
                  max={5000}
                  value={maxCommits}
                  disabled={isLoading}
                  onChange={(e) => setMaxCommits(Number(e.target.value))}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="memory-max-index-nodes">Max Search Index Nodes</Label>
                <Input
                  id="memory-max-index-nodes"
                  type="number"
                  min={1000}
                  max={200000}
                  value={maxIndexNodes}
                  disabled={isLoading}
                  onChange={(e) => setMaxIndexNodes(Number(e.target.value))}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="memory-max-heap">Max Heap Ceiling (MB)</Label>
                <Input
                  id="memory-max-heap"
                  type="number"
                  min={128}
                  max={2048}
                  value={maxHeapMb}
                  disabled={isLoading}
                  onChange={(e) => setMaxHeapMb(Number(e.target.value))}
                />
              </div>
            </div>
          </form>
        </DialogBody>

        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form={FORM_ID} variant="primary" disabled={isLoading}>
            <Save />
            {isLoading ? "Saving…" : "Save Limits"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
