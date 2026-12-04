import * as React from "react";
import { useEffect } from "react";
import { Wifi, WifiOff, RefreshCw } from "lucide-react";
import { cn } from "../lib/cn";
import { Tooltip } from "../components/ui/tooltip";
import { useOfflineStore } from "./offlineStore";

interface OfflineStatusIndicatorProps {
  workspaceId?: string | undefined;
}

/**
 * Sync indicator (docs/ui-ux.md §21, §73): small, indicator + text, details on click.
 * States: LIVE (online), OFFLINE (with queued count), RECOVERING (reconnecting).
 */
export const OfflineStatusIndicator: React.FC<OfflineStatusIndicatorProps> = ({ workspaceId }) => {
  const status = useOfflineStore((s) => s.status);
  const loadStatus = useOfflineStore((s) => s.loadStatus);
  const setModalOpen = useOfflineStore((s) => s.setModalOpen);

  useEffect(() => {
    void loadStatus(workspaceId);
    const interval = setInterval(() => void loadStatus(workspaceId), 10_000);
    return () => clearInterval(interval);
  }, [workspaceId, loadStatus]);

  const { connectivity, isSimulated, pendingMutationCount } = status;

  const spec =
    connectivity === "offline"
      ? { label: pendingMutationCount > 0 ? `Offline · ${pendingMutationCount} queued` : "Offline", tone: "text-warn", Icon: WifiOff, motion: "" }
      : connectivity === "reconnecting"
        ? { label: "Recovering", tone: "text-info", Icon: RefreshCw, motion: "animate-spin-slow" }
        : { label: "Live", tone: "text-live", Icon: Wifi, motion: "" };

  // Like VS Code, the status bar stays quiet while everything is normal.
  if (connectivity !== "offline" && connectivity !== "reconnecting" && pendingMutationCount === 0) return null;

  return (
    <Tooltip content={`Connectivity: ${connectivity}${isSimulated ? " (simulated)" : ""}. Click for offline queue & sync.`} side="top">
      <button
        type="button"
        id="offline-status-indicator"
        data-testid="offline-status-indicator"
        data-connectivity={connectivity}
        onClick={() => setModalOpen(true)}
        className={cn(
          "inline-flex h-full items-center gap-1 rounded-sm px-1.5 text-xs transition-ui hover:bg-surface-hover outline-none focus-visible:shadow-[var(--focus-ring)]",
          spec.tone,
        )}
      >
        <spec.Icon className={cn("size-3.5", spec.motion)} aria-hidden="true" />
        <span>{spec.label}</span>
      </button>
    </Tooltip>
  );
};
