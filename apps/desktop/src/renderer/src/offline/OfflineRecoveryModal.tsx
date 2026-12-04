import React, { useEffect, useState } from "react";
import {
  Wifi,
  WifiOff,
  RefreshCw,
  CloudUpload,
  GitMerge,
  ShieldCheck,
  ShieldAlert,
  Radio,
  X,
  TriangleAlert,
  CheckCircle2,
  RotateCcw,
  Trash2,
  Loader2,
  Clock,
  Lock,
  Timer,
  Layers,
  Inbox,
} from "lucide-react";
import type { OfflineStatusSummary } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { sentenceCase } from "../lib/format";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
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
import { useOfflineStore } from "./offlineStore";

interface OfflineRecoveryModalProps {
  workspaceId?: string | undefined;
  onClose?: (() => void) | undefined;
}

const CONNECTIVITY_SPEC: Record<
  OfflineStatusSummary["connectivity"],
  { tone: "success" | "warn" | "info"; text: string; icon: React.ElementType }
> = {
  online: { tone: "success", text: "text-success", icon: Wifi },
  offline: { tone: "warn", text: "text-warn", icon: WifiOff },
  reconnecting: { tone: "info", text: "text-info", icon: RefreshCw },
};

/**
 * Offline Resilience & Sync Recovery (Screens 29/30, TASK-OFFLINE-001..008): pending
 * offline mutations, sync conflicts, cached policy TTL, and a network simulator.
 */
export const OfflineRecoveryModal: React.FC<OfflineRecoveryModalProps> = ({
  workspaceId = "default",
  onClose,
}) => {
  const {
    status,
    mutations,
    isModalOpen,
    isLoading,
    error,
    successMessage,
    loadStatus,
    loadMutations,
    setSimulatedStatus,
    retryMutation,
    discardMutation,
    triggerSync,
    setModalOpen,
    clearMessages,
  } = useOfflineStore();

  const [activeTab, setActiveTab] = useState<"pending" | "conflicts" | "policy" | "simulator">("pending");

  useEffect(() => {
    if (isModalOpen) {
      void loadStatus(workspaceId);
      void loadMutations(workspaceId);
    }
  }, [isModalOpen, workspaceId, loadStatus, loadMutations]);

  if (!isModalOpen) return null;

  const handleClose = () => {
    clearMessages();
    setModalOpen(false);
    onClose?.();
  };

  const handleSyncNow = async () => {
    await triggerSync(workspaceId);
  };

  const pendingList = mutations.filter((m) => m.status === "pending" || m.status === "syncing");
  const conflictList = mutations.filter((m) => m.status === "conflict");

  const connectivity = CONNECTIVITY_SPEC[status.connectivity];
  const ConnectivityIcon = connectivity.icon;
  const simOffline = status.connectivity === "offline" && status.isSimulated;
  const simReconnecting = status.connectivity === "reconnecting" && status.isSimulated;
  const realNetwork = !status.isSimulated;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
    >
      <DialogContent data-testid="offline-recovery-modal" size="lg" hideClose aria-describedby="offline-recovery-desc">
        <DialogHeader className="flex-row items-start gap-3 pr-4">
          <span
            className={cn(
              "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-surface-raised",
              connectivity.text,
            )}
          >
            <ConnectivityIcon className={cn("size-4", status.connectivity === "reconnecting" && "animate-spin-slow")} aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <DialogTitle>Offline Resilience &amp; Sync Recovery</DialogTitle>
              <Badge tone={connectivity.tone} data-testid="offline-connectivity-badge">
                {`P1 ${sentenceCase(status.connectivity)}${status.isSimulated ? " (SIM)" : ""}`}
              </Badge>
            </div>
            <DialogDescription id="offline-recovery-desc">
              Local changes are saved first and reconciled with the backend when connectivity returns.
            </DialogDescription>
          </div>
          <Button
            data-testid="offline-modal-close-btn"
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
          onValueChange={(value) => setActiveTab(value as "pending" | "conflicts" | "policy" | "simulator")}
          className="flex min-h-0 flex-1 flex-col"
        >
          <TabsList appearance="line" className="min-h-9 shrink-0 border-b border-border-subtle px-2">
            <TabsTrigger value="pending" data-testid="tab-pending">
              <CloudUpload className="size-3.5" aria-hidden="true" />
              Pending Changes ({pendingList.length})
            </TabsTrigger>
            <TabsTrigger value="conflicts" data-testid="tab-conflicts">
              <GitMerge className="size-3.5" aria-hidden="true" />
              Conflicts &amp; Review ({conflictList.length})
            </TabsTrigger>
            <TabsTrigger value="policy" data-testid="tab-policy">
              <ShieldCheck className="size-3.5" aria-hidden="true" />
              Security &amp; Policy TTL
            </TabsTrigger>
            <TabsTrigger value="simulator" data-testid="tab-simulator">
              <Radio className="size-3.5" aria-hidden="true" />
              Network Simulator
            </TabsTrigger>
          </TabsList>

          {/* Alerts: E2E asserts on these inline banners, so they stay inline (tokens only). */}
          {error || successMessage ? (
            <div className="flex flex-col gap-2 px-4 pt-3">
              {error ? (
                <p
                  data-testid="offline-error-msg"
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-danger/40 bg-danger-bg px-2.5 py-2 text-xs text-danger animate-fade-in"
                >
                  <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden="true" />
                  <span>{error}</span>
                </p>
              ) : null}
              {successMessage ? (
                <p
                  data-testid="offline-success-msg"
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
            {/* Screen 29 — pending changes */}
            <TabsContent value="pending" className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-surface-raised px-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-md font-semibold text-fg">Screen 29 — Offline Work Recovery</div>
                  <div className="text-xs text-fg-muted">
                    {pendingList.length} local change(s) pending. Saved locally; not yet synchronized.
                  </div>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  className="shrink-0"
                  data-testid="btn-sync-now"
                  onClick={() => void handleSyncNow()}
                  disabled={isLoading}
                  loading={isLoading}
                >
                  {!isLoading ? <CloudUpload aria-hidden="true" /> : null}
                  Sync Now
                </Button>
              </div>

              <div data-testid="pending-mutations-list" className="flex flex-col gap-2">
                {isLoading && mutations.length === 0 ? (
                  <SkeletonRows rows={3} />
                ) : pendingList.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<Inbox />}
                    title="All synced"
                    description="No pending offline changes. All local edits are synchronized with the backend."
                  />
                ) : (
                  <ul className="flex flex-col gap-2" aria-label="Pending mutations">
                    {pendingList.map((m) => (
                      <li
                        key={m.id}
                        data-testid={`mutation-item-${m.id}`}
                        className="flex items-center justify-between gap-3 rounded-md border border-border bg-surface-raised px-3 py-2.5 transition-ui hover:border-border-strong"
                      >
                        <div className="flex min-w-0 items-start gap-2.5">
                          {m.status === "syncing" ? (
                            <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin-slow text-live" aria-label="Syncing" />
                          ) : (
                            <Clock className="mt-0.5 size-4 shrink-0 text-info" aria-label="Pending" />
                          )}
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono text-md font-semibold text-info">{m.action}</span>
                              <Badge tone="outline">{m.entityType}</Badge>
                              {m.attempts > 0 ? (
                                <span className="text-2xs text-fg-subtle">{m.attempts} attempt(s)</span>
                              ) : null}
                            </div>
                            <div className="mt-0.5 font-mono text-2xs tabular-nums text-fg-subtle">
                              ID: {m.id.slice(0, 8)} &bull; {new Date(m.clientTimestamp).toLocaleTimeString()}
                            </div>
                            {m.error ? <p className="mt-0.5 text-xs text-danger">{m.error}</p> : null}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            variant="secondary"
                            size="xs"
                            data-testid={`btn-retry-mutation-${m.id}`}
                            onClick={() => void retryMutation(m.id)}
                            disabled={isLoading}
                          >
                            <RotateCcw /> Retry
                          </Button>
                          <Button
                            variant="danger"
                            size="xs"
                            data-testid={`btn-discard-mutation-${m.id}`}
                            onClick={() => void discardMutation(m.id)}
                            disabled={isLoading}
                          >
                            <Trash2 /> Discard
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </TabsContent>

            {/* Screen 30 — conflicts */}
            <TabsContent value="conflicts" className="flex flex-col gap-3">
              <p className="text-sm text-fg-muted">
                Screen 30 — Conflict Recovery. The project state changed remotely while you were offline.
              </p>

              <div data-testid="conflict-mutations-list" className="flex flex-col gap-2">
                {conflictList.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<GitMerge />}
                    title="No conflicts"
                    description="No synchronization conflicts detected."
                  />
                ) : (
                  <ul className="flex flex-col gap-2" aria-label="Conflicting mutations">
                    {conflictList.map((m) => (
                      <li
                        key={m.id}
                        data-testid={`conflict-item-${m.id}`}
                        className="rounded-md border border-warn/40 bg-warn-bg px-3 py-3"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 font-mono text-md font-semibold text-warn">
                            <TriangleAlert className="size-3.5" aria-hidden="true" />
                            {m.action}
                          </span>
                          <Badge tone="warn">Requires Review</Badge>
                        </div>
                        <p className="mt-1.5 text-xs text-fg">{m.error ?? "Concurrent edit conflict detected on server."}</p>
                        {m.conflictDetailsJson ? (
                          <pre className="mt-2 max-h-40 overflow-auto rounded-sm border border-border-subtle bg-surface-sunken p-2 font-mono text-2xs text-fg-muted">
                            {m.conflictDetailsJson}
                          </pre>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </TabsContent>

            {/* Policy TTL */}
            <TabsContent value="policy" className="flex flex-col gap-3">
              <div className="rounded-md border border-border bg-surface-raised px-3 py-3">
                <div className="flex items-center gap-2 text-md font-semibold text-fg">
                  <Lock className="size-4 text-agent" aria-hidden="true" />
                  Offline security &amp; policy expiry
                </div>
                <p className="mt-1.5 text-xs leading-relaxed text-fg-muted">
                  To prevent offline mode from becoming a permission bypass (docs/security.md #244), security policies and
                  capability grants are cached with a strict validity period (24 hours). If offline duration exceeds this
                  TTL, high-privilege operations automatically downgrade to safe local editing.
                </p>
              </div>

              {/* A property list (VS Code settings style), not tiles. */}
              <dl className="divide-y divide-border-subtle rounded-md border border-border-subtle text-sm">
                <div className="flex items-center gap-3 px-3 py-1.5">
                  <dt className="w-40 shrink-0 text-fg-muted">Policy cache</dt>
                  <dd className={cn("flex min-w-0 items-center gap-1.5", status.policy.valid ? "text-success" : "text-danger")}>
                    {status.policy.valid ? <ShieldCheck className="size-3.5 shrink-0" aria-hidden="true" /> : <ShieldAlert className="size-3.5 shrink-0" aria-hidden="true" />}
                    <span className="truncate">{status.policy.valid ? "Valid and active" : "Expired"}</span>
                  </dd>
                </div>
                <div className="flex items-center gap-3 px-3 py-1.5">
                  <dt className="w-40 shrink-0 text-fg-muted">Privilege level</dt>
                  <dd className={cn("flex min-w-0 items-center gap-1.5", status.policy.downgraded ? "text-warn" : "text-fg")}>
                    {status.policy.downgraded ? <TriangleAlert className="size-3.5 shrink-0" aria-hidden="true" /> : <ShieldCheck className="size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />}
                    <span className="truncate">{status.policy.downgraded ? "Downgraded to safe local editing" : "Standard"}</span>
                  </dd>
                </div>
                <div className="flex items-center gap-3 px-3 py-1.5">
                  <dt className="w-40 shrink-0 text-fg-muted">Time remaining</dt>
                  <dd className="flex min-w-0 items-center gap-1.5 tabular-nums text-fg">
                    <Timer className="size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
                    <span className="truncate">{Math.round(status.policy.ttlRemainingMs / (1000 * 60))} min</span>
                  </dd>
                </div>
                <div className="flex items-center gap-3 px-3 py-1.5">
                  <dt className="w-40 shrink-0 text-fg-muted">Project mode</dt>
                  <dd className="flex min-w-0 items-center gap-1.5 font-mono text-fg">
                    <Layers className="size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
                    <span className="truncate">{status.projectMode}</span>
                  </dd>
                </div>
              </dl>
            </TabsContent>

            {/* Network simulator */}
            <TabsContent value="simulator" className="flex flex-col gap-3">
              <p className="text-sm text-fg-muted">
                Simulate connectivity states to check how the workspace behaves offline.
              </p>

              <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Network simulation">
                <Button
                  variant={simOffline ? "primary" : "outline"}
                  size="sm"
                  aria-pressed={simOffline}
                  data-testid="btn-sim-offline"
                  onClick={() => void setSimulatedStatus("offline")}
                  className={cn(!simOffline && "text-warn hover:text-warn")}
                >
                  <WifiOff /> Force Offline Mode
                </Button>

                <Button
                  variant={simReconnecting ? "primary" : "outline"}
                  size="sm"
                  aria-pressed={simReconnecting}
                  data-testid="btn-sim-reconnecting"
                  onClick={() => void setSimulatedStatus("reconnecting")}
                  className={cn(!simReconnecting && "text-info hover:text-info")}
                >
                  <RefreshCw /> Simulate Reconnecting
                </Button>

                <Button
                  variant={realNetwork ? "primary" : "outline"}
                  size="sm"
                  aria-pressed={realNetwork}
                  data-testid="btn-sim-online"
                  onClick={() => void setSimulatedStatus(null)}
                  className={cn(!realNetwork && "text-success hover:text-success")}
                >
                  <Wifi /> Restore Real Network
                </Button>
              </div>

              <div className="flex items-center gap-2 rounded-md border border-border-subtle bg-surface-raised px-3 py-2 text-xs text-fg-muted">
                <ConnectivityIcon className={cn("size-3.5", connectivity.text, status.connectivity === "reconnecting" && "animate-spin-slow")} aria-hidden="true" />
                <span>
                  Current state: <span className="font-semibold text-fg">{status.connectivity}</span>
                  {status.isSimulated ? " (simulated)" : " (real network)"} · {status.pendingMutationCount} pending ·{" "}
                  {status.conflictCount} conflict(s)
                </span>
              </div>
            </TabsContent>
          </DialogBody>
        </Tabs>

        <DialogFooter className="justify-between">
          <span className="font-mono text-2xs text-fg-subtle">
            Workspace: {workspaceId}
          </span>
          <Button variant="ghost" size="sm" onClick={handleClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
