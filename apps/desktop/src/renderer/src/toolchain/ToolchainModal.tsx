import React, { useEffect, useState } from "react";
import { Wrench, RefreshCw, CheckCircle2, CircleOff, TriangleAlert, SearchX, X } from "lucide-react";
import type { ToolchainItem } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { EmptyState } from "../components/ui/empty-state";
import { SkeletonRows } from "../components/ui/skeleton";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";

interface ToolchainModalProps {
  isOpen: boolean;
  onClose: () => void;
}

/**
 * Toolchain Manager: lists compilers / developer tools detected on the local PATH.
 * Escape, backdrop click, and focus trapping are handled by the Dialog primitive.
 */
export const ToolchainModal: React.FC<ToolchainModalProps> = ({ isOpen, onClose }) => {
  const [tools, setTools] = useState<ToolchainItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchTools = async () => {
    setIsLoading(true);
    setError(null);
    try {
      const result = await window.conflux.toolchain.detect({});
      if (result.ok) {
        setTools(result.data.tools);
      } else {
        setError(result.error.message);
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      void fetchTools();
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const installedCount = tools.filter((t) => t.isAvailable).length;
  const showSkeleton = isLoading && tools.length === 0;
  const showEmpty = !isLoading && !error && tools.length === 0;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent id="toolchain-modal" size="lg" hideClose aria-describedby="toolchain-modal-desc">
        <DialogHeader className="flex-row items-start gap-3 pr-4">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-surface-raised text-fg-muted">
            <Wrench className="size-4" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <DialogTitle>Toolchain Manager</DialogTitle>
            <DialogDescription id="toolchain-modal-desc">
              {installedCount} of {tools.length} detected tools available
            </DialogDescription>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void fetchTools()}
              disabled={isLoading}
              loading={isLoading}
            >
              {!isLoading ? <RefreshCw aria-hidden="true" /> : null}
              {isLoading ? "Scanning..." : "Rescan"}
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}>
              <X />
            </Button>
          </div>
        </DialogHeader>

        <DialogBody id="toolchain-list" className="px-0 py-0">
          {showSkeleton ? (
            <div className="px-3 py-2">
              <p className="px-1 pb-1 text-xs text-fg-muted">
                Scanning local environment for compilers and developer tools...
              </p>
              <SkeletonRows rows={6} />
            </div>
          ) : null}

          {error ? (
            <EmptyState
              compact
              tone="danger"
              icon={<TriangleAlert />}
              title="Detection failed"
              description={`Error detecting tools: ${error}`}
              action={
                <Button variant="secondary" size="sm" onClick={() => void fetchTools()} disabled={isLoading}>
                  <RefreshCw /> Try again
                </Button>
              }
            />
          ) : null}

          {showEmpty ? (
            <EmptyState
              compact
              icon={<SearchX />}
              title="No tools detected"
              description="Nothing was found on the system PATH. Install a compiler or developer tool and rescan."
              action={
                <Button variant="secondary" size="sm" onClick={() => void fetchTools()}>
                  <RefreshCw /> Rescan
                </Button>
              }
            />
          ) : null}

          {tools.length > 0 ? (
            <ul className="divide-y divide-border-subtle" aria-label="Detected tools">
              {tools.map((tool) => (
                <li
                  key={tool.id}
                  className={cn(
                    "toolchain-row flex items-center justify-between gap-3 px-4 py-2.5 transition-ui hover:bg-surface-hover",
                    !tool.isAvailable && "opacity-65",
                  )}
                  data-testid={`toolchain-row-${tool.id}`}
                >
                  <div className="flex min-w-0 items-start gap-2.5">
                    {tool.isAvailable ? (
                      <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
                    ) : (
                      <CircleOff className="mt-0.5 size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
                    )}
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-md font-semibold text-fg">{tool.name}</span>
                        {tool.version ? (
                          <Badge tone="info" className="font-mono normal-case tracking-normal">
                            {tool.version}
                          </Badge>
                        ) : null}
                      </div>
                      {tool.path ? (
                        <div className="mt-0.5 break-all font-mono text-2xs text-fg-subtle">{tool.path}</div>
                      ) : (
                        <div className="mt-0.5 text-2xs text-fg-subtle">
                          {tool.isAvailable ? "Available on PATH" : "Not found on system PATH"}
                        </div>
                      )}
                    </div>
                  </div>

                  <Badge tone={tool.isAvailable ? "success" : "neutral"} className="shrink-0">
                    {tool.isAvailable ? "Available" : "Missing"}
                  </Badge>
                </li>
              ))}
            </ul>
          ) : null}
        </DialogBody>

        <DialogFooter className="justify-between">
          <span className="text-xs text-fg-subtle">Tools detected via local PATH inspection.</span>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
