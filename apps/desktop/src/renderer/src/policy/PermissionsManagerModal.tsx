import React, { useEffect, useState, useCallback } from "react";
import { ShieldCheck, ShieldOff, Lock, ScrollText, TriangleAlert, X, Bot, Clock } from "lucide-react";
import type { ApprovalRecord, PersistentPermissionRecord } from "@conflux/ipc";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { sentenceCase } from "../lib/format";
import { Kbd } from "../components/ui/kbd";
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

interface PermissionsManagerModalProps {
  workspaceId: string | null;
  isOpen: boolean;
  onClose: () => void;
}

const APPROVAL_TONE: Record<string, "success" | "danger" | "warn" | "info"> = {
  approved: "success",
  rejected: "danger",
  expired: "warn",
};

/**
 * Policy & Permissions Manager (Sections 42 & 43): persistent scoped permissions
 * granted via "remember this decision", and the approval audit trail with parameter
 * fingerprints. Escape / backdrop / focus trapping come from the Dialog primitive.
 */
export const PermissionsManagerModal: React.FC<PermissionsManagerModalProps> = ({
  workspaceId,
  isOpen,
  onClose,
}) => {
  const [activeTab, setActiveTab] = useState<"permissions" | "audit">("permissions");
  const [permissions, setPermissions] = useState<PersistentPermissionRecord[]>([]);
  const [auditLogs, setAuditLogs] = useState<ApprovalRecord[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    if (!workspaceId) return;
    setIsLoading(true);
    setError(null);
    try {
      const [permsResult, auditResult] = await Promise.all([
        window.conflux.permission.list({ workspaceId }),
        window.conflux.approval.list({ workspaceId }),
      ]);

      if (permsResult.ok) {
        setPermissions(permsResult.data.permissions);
      } else {
        setError(permsResult.error.message);
      }

      if (auditResult.ok) {
        setAuditLogs(auditResult.data.approvals);
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setIsLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    if (isOpen) {
      void loadData();
    }
  }, [isOpen, loadData]);

  const handleRevoke = async (permissionId: string) => {
    if (!workspaceId) return;
    try {
      const result = await window.conflux.permission.revoke({
        workspaceId,
        permissionId,
      });
      if (result.ok && result.data.success) {
        setPermissions((prev) => prev.filter((p) => p.permissionId !== permissionId));
      }
    } catch {
      // Ignored
    }
  };

  if (!isOpen) return null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent id="permissions-manager-modal" size="lg" hideClose aria-describedby="permissions-modal-desc">
        <DialogHeader className="flex-row items-start gap-3 pr-4">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-surface-raised text-agent">
            <ShieldCheck className="size-4" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <DialogTitle id="permissions-modal-title">Policy &amp; Permissions Manager</DialogTitle>
            <DialogDescription id="permissions-modal-desc">
              Scoped grants agents may use without asking again, and the signed decision history behind them.
            </DialogDescription>
          </div>
          <Button
            id="permissions-modal-close-btn"
            variant="ghost"
            size="icon-sm"
            aria-label="Close"
            className="shrink-0"
            onClick={onClose}
          >
            <X />
          </Button>
        </DialogHeader>

        <Tabs
          value={activeTab}
          onValueChange={(value) => setActiveTab(value as "permissions" | "audit")}
          className="flex min-h-0 flex-1 flex-col"
        >
          <TabsList appearance="line" className="min-h-9 shrink-0 border-b border-border-subtle px-2">
            <TabsTrigger value="permissions" id="tab-permissions">
              <Lock className="size-3.5" aria-hidden="true" />
              Persistent Scoped Permissions ({permissions.length})
            </TabsTrigger>
            <TabsTrigger value="audit" id="tab-audit">
              <ScrollText className="size-3.5" aria-hidden="true" />
              Approval Audit Trail ({auditLogs.length})
            </TabsTrigger>
          </TabsList>

          <DialogBody>
            {error ? (
              <p
                role="alert"
                className="mb-3 flex items-start gap-2 rounded-md border border-danger/40 bg-danger-bg px-2.5 py-2 text-xs text-danger"
              >
                <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden="true" />
                <span>{error}</span>
              </p>
            ) : null}

            {isLoading ? (
              <div>
                <p className="px-1 pb-1 text-xs text-fg-muted">Loading permissions...</p>
                <SkeletonRows rows={4} />
              </div>
            ) : (
              <>
                <TabsContent value="permissions">
                  {permissions.length === 0 ? (
                    <EmptyState
                      id="no-permissions-message"
                      icon={<Lock />}
                      title="No permissions"
                      description={
                        <>
                          No active persistent permissions.
                          <br />
                          <span className="text-xs text-fg-subtle">
                            When approving an agent action, check &quot;Remember this decision for this session&quot; to
                            grant scoped persistent permissions.
                          </span>
                        </>
                      }
                    />
                  ) : (
                    <ul className="flex flex-col gap-2" aria-label="Persistent permissions">
                      {permissions.map((perm) => (
                        <li
                          key={perm.permissionId}
                          className="permission-item flex items-center justify-between gap-3 rounded-md border border-border bg-surface-raised px-3 py-2.5 transition-ui hover:border-border-strong"
                        >
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-md font-semibold text-fg">{perm.toolName}</span>
                              <Badge tone="agent" className="normal-case tracking-normal">
                                <Bot aria-hidden="true" />
                                Agent: {perm.agentId}
                              </Badge>
                            </div>
                            <div className="mt-0.5 break-all font-mono text-xs text-fg-muted">
                              Pattern: {perm.resourcePattern}
                            </div>
                            <div className="mt-1 flex items-center gap-1 text-2xs text-fg-subtle">
                              <Clock className="size-3" aria-hidden="true" />
                              Expires: {new Date(perm.expiresAt).toLocaleString()}
                            </div>
                          </div>
                          <Button
                            variant="danger"
                            size="sm"
                            className="revoke-perm-btn shrink-0"
                            onClick={() => void handleRevoke(perm.permissionId)}
                          >
                            <ShieldOff /> Revoke
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}
                </TabsContent>

                <TabsContent value="audit">
                  {auditLogs.length === 0 ? (
                    <EmptyState
                      id="no-audit-message"
                      icon={<ScrollText />}
                      title="No audit history"
                      description="No approval audit history recorded yet."
                    />
                  ) : (
                    <ul className="flex flex-col gap-2" aria-label="Approval audit trail">
                      {auditLogs.map((log) => (
                        <li
                          key={log.approvalId}
                          className="rounded-md border border-border bg-surface-raised px-3 py-2 text-sm transition-ui hover:border-border-strong"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-semibold text-fg">
                              {log.toolName} ({log.agentId})
                            </span>
                            <Badge tone={APPROVAL_TONE[log.status] ?? "info"} className="shrink-0">
                              {sentenceCase(log.status)}
                            </Badge>
                          </div>
                          <div className="mt-0.5 truncate font-mono text-2xs text-fg-muted" title={log.parametersHash}>
                            SHA-256: {log.parametersHash}
                          </div>
                          <div className="mt-1 flex items-center justify-between gap-2 text-2xs text-fg-subtle">
                            <span>Decided by: {log.decidedBy ?? "Pending"}</span>
                            <span className="font-mono tabular-nums">{new Date(log.requestedAt).toLocaleString()}</span>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </TabsContent>
              </>
            )}
          </DialogBody>
        </Tabs>

        <DialogFooter className="justify-between">
          <span className="inline-flex items-center gap-1.5 text-xs text-fg-subtle">
            Press <Kbd>Esc</Kbd> to dismiss
          </span>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
