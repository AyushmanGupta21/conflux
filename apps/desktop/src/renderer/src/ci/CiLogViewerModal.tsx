import React, { useState } from "react";
import { Check, Copy, ScrollText, Search, X } from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { Input } from "../components/ui/input";
import { EmptyState } from "../components/ui/empty-state";
import { SkeletonLines } from "../components/ui/skeleton";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { useCiStore } from "./ciStore";

interface CiLogViewerModalProps {
  jobId: string;
  onClose: () => void;
}

export function CiLogViewerModal({ jobId, onClose }: CiLogViewerModalProps): JSX.Element {
  const logData = useCiStore((state) => state.jobLogs[jobId]);
  const activeRun = useCiStore((state) => state.activeRun);
  const [filterQuery, setFilterQuery] = useState("");
  const [copied, setCopied] = useState(false);

  const rawContent = logData?.content || "Loading logs…";
  const lines = rawContent.split("\n");
  const filteredLines = filterQuery
    ? lines.filter((line) => line.toLowerCase().includes(filterQuery.toLowerCase()))
    : lines;

  const jobName = activeRun?.jobs.find((j) => j.jobId === jobId)?.name || `Job #${jobId}`;

  const handleCopy = () => {
    void navigator.clipboard.writeText(rawContent);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        size="xl"
        hideClose
        data-testid="ci-log-modal"
        aria-describedby={undefined}
        className="h-[80vh]"
      >
        {/* Header */}
        <DialogHeader className="shrink-0 flex-row flex-wrap items-center gap-2 bg-surface-raised pr-4">
          <ScrollText className="size-4 shrink-0 text-fg-muted" aria-hidden="true" />
          <DialogTitle className="min-w-0 truncate text-md">{jobName} Logs</DialogTitle>
          {logData?.isTruncated && <Badge tone="warn">Truncated to last 250KB</Badge>}

          <div className="ml-auto flex items-center gap-1.5">
            <div className="w-[180px]">
              <Input
                size="sm"
                type="text"
                placeholder="Filter logs..."
                aria-label="Filter logs"
                leading={<Search />}
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                data-testid="ci-log-filter-input"
              />
            </div>
            <Button variant="ghost" size="sm" onClick={handleCopy} data-testid="btn-copy-ci-logs" disabled={!logData}>
              {copied ? (
                <>
                  <Check className="text-success" /> Copied
                </>
              ) : (
                <>
                  <Copy /> Copy
                </>
              )}
            </Button>
            <Button variant="ghost" size="icon-sm" onClick={onClose} data-testid="btn-close-ci-logs" aria-label="Close logs">
              <X />
            </Button>
          </div>
        </DialogHeader>

        {/* Log Viewer Content */}
        <div
          data-testid="ci-log-content"
          className={cn(
            "min-h-0 flex-1 overflow-auto bg-surface-terminal px-3 py-2",
            "whitespace-pre-wrap break-all font-mono text-2xs leading-[18px] text-fg",
          )}
        >
          {!logData ? (
            <SkeletonLines lines={6} className="py-2" />
          ) : filteredLines.length === 0 ? (
            <EmptyState
              compact
              icon={<Search />}
              title="No matches"
              description="No log lines match filter query."
              action={
                <Button variant="ghost" size="xs" onClick={() => setFilterQuery("")}>
                  Clear filter
                </Button>
              }
            />
          ) : (
            filteredLines.map((line, idx) => (
              <div key={idx} className="min-h-[18px] rounded-sm px-1 -mx-1 transition-ui hover:bg-surface-hover">
                {line}
              </div>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
