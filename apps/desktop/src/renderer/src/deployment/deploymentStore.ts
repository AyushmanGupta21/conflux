/**
 * Deployment Zustand Store.
 * Manages provider connections, deployments, production approval flows, and audit logs.
 */

import { create } from "zustand";
import type {
  DeploymentApprovalStatus,
  DeploymentAuditLog,
  DeploymentConnection,
  DeploymentEnvironment,
  DeploymentProviderType,
  DeploymentRecord,
  DeploymentStatus,
} from "@conflux/ipc";

export interface DeploymentState {
  connections: DeploymentConnection[];
  deployments: DeploymentRecord[];
  auditLogs: DeploymentAuditLog[];
  activeTab: "deployments" | "connections" | "audits";
  isLoading: boolean;
  isConnectModalOpen: boolean;
  isDeployModalOpen: boolean;
  selectedDeployment: DeploymentRecord | null;
  error: string | null;
  successMessage: string | null;
  testResults: Record<string, { ok: boolean; message?: string | undefined }>;

  // Actions
  loadAll: (workspaceId: string) => Promise<void>;
  loadConnections: (workspaceId: string) => Promise<void>;
  loadDeployments: (workspaceId: string) => Promise<void>;
  loadAuditLogs: (workspaceId: string) => Promise<void>;
  connectAccount: (
    workspaceId: string,
    params: {
      provider: DeploymentProviderType;
      name: string;
      token: string;
      projectIdOrSiteId: string;
    },
  ) => Promise<boolean>;
  disconnectAccount: (workspaceId: string, connectionId: string) => Promise<boolean>;
  testConnection: (
    workspaceId: string,
    connectionId: string,
  ) => Promise<{ ok: boolean; message?: string | undefined }>;
  createDeployment: (
    workspaceId: string,
    params: {
      connectionId: string;
      environment: DeploymentEnvironment;
      branch: string;
      commitSha?: string | undefined;
    },
  ) => Promise<boolean>;
  approveProductionDeployment: (
    workspaceId: string,
    deploymentId: string,
    decision: "approved" | "rejected",
    approver: string,
    notes?: string | undefined,
  ) => Promise<boolean>;
  rollback: (workspaceId: string, deploymentId: string) => Promise<boolean>;
  setActiveTab: (tab: "deployments" | "connections" | "audits") => void;
  setConnectModalOpen: (open: boolean) => void;
  setDeployModalOpen: (open: boolean) => void;
  setSelectedDeployment: (deployment: DeploymentRecord | null) => void;
  clearMessages: () => void;
}

export const useDeploymentStore = create<DeploymentState>((set, get) => ({
  connections: [],
  deployments: [],
  auditLogs: [],
  activeTab: "deployments",
  isLoading: false,
  isConnectModalOpen: false,
  isDeployModalOpen: false,
  selectedDeployment: null,
  error: null,
  successMessage: null,
  testResults: {},

  loadAll: async (workspaceId: string) => {
    set({ isLoading: true, error: null });
    await Promise.all([
      get().loadConnections(workspaceId),
      get().loadDeployments(workspaceId),
      get().loadAuditLogs(workspaceId),
    ]);
    set({ isLoading: false });
  },

  loadConnections: async (workspaceId: string) => {
    try {
      const res = await window.conflux.deployment.listConnections({ workspaceId });
      if (res.ok) {
        set({ connections: res.data.connections });
      } else {
        set({ error: res.error.message });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  loadDeployments: async (workspaceId: string) => {
    try {
      const res = await window.conflux.deployment.listDeployments({ workspaceId });
      if (res.ok) {
        set({ deployments: res.data.deployments });
      } else {
        set({ error: res.error.message });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  loadAuditLogs: async (workspaceId: string) => {
    try {
      const res = await window.conflux.deployment.listAuditLogs({ workspaceId });
      if (res.ok) {
        set({ auditLogs: res.data.audits });
      } else {
        set({ error: res.error.message });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  connectAccount: async (workspaceId, params) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.deployment.connectAccount({
        workspaceId,
        provider: params.provider,
        name: params.name,
        token: params.token,
        projectIdOrSiteId: params.projectIdOrSiteId,
      });

      if (res.ok) {
        set((state) => ({
          connections: [res.data.connection, ...state.connections],
          isConnectModalOpen: false,
          isLoading: false,
          successMessage: `Connected provider "${res.data.connection.name}" successfully!`,
        }));
        return true;
      } else {
        set({ error: res.error.message, isLoading: false });
        return false;
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), isLoading: false });
      return false;
    }
  },

  disconnectAccount: async (workspaceId, connectionId) => {
    try {
      const res = await window.conflux.deployment.disconnectAccount({ workspaceId, connectionId });
      if (res.ok && res.data.success) {
        set((state) => ({
          connections: state.connections.filter((c) => c.connectionId !== connectionId),
          deployments: state.deployments.filter((d) => d.connectionId !== connectionId),
          successMessage: "Account disconnected successfully.",
        }));
        return true;
      } else {
        set({ error: res.ok ? "Failed to disconnect" : res.error.message });
        return false;
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  },

  testConnection: async (workspaceId, connectionId) => {
    try {
      const res = await window.conflux.deployment.testConnection({ workspaceId, connectionId });
      if (res.ok) {
        set((state) => ({
          testResults: { ...state.testResults, [connectionId]: res.data },
        }));
        void get().loadConnections(workspaceId);
        return res.data;
      } else {
        const failure = { ok: false, message: res.error.message };
        set((state) => ({
          testResults: { ...state.testResults, [connectionId]: failure },
        }));
        return failure;
      }
    } catch (err) {
      const failure = { ok: false, message: err instanceof Error ? err.message : String(err) };
      set((state) => ({
        testResults: { ...state.testResults, [connectionId]: failure },
      }));
      return failure;
    }
  },

  createDeployment: async (workspaceId, params) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.deployment.createDeployment({
        workspaceId,
        connectionId: params.connectionId,
        environment: params.environment,
        branch: params.branch,
        commitSha: params.commitSha,
      });

      if (res.ok) {
        const msg = res.data.requiresApproval
          ? "Production deployment queued. Awaiting verification and human approval."
          : `Deployment triggered! Status: ${res.data.deployment.status}`;

        set((state) => ({
          deployments: [res.data.deployment, ...state.deployments],
          isDeployModalOpen: false,
          isLoading: false,
          successMessage: msg,
        }));

        void get().loadAuditLogs(workspaceId);
        return true;
      } else {
        set({ error: res.error.message, isLoading: false });
        return false;
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), isLoading: false });
      return false;
    }
  },

  approveProductionDeployment: async (workspaceId, deploymentId, decision, approver, notes) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.deployment.approveProductionDeployment({
        workspaceId,
        deploymentId,
        decision,
        approver,
        notes,
      });

      if (res.ok) {
        const msg =
          decision === "approved"
            ? "Production deployment approved and deployed successfully!"
            : "Production deployment rejected.";

        set((state) => ({
          deployments: state.deployments.map((d) =>
            d.deploymentId === deploymentId ? res.data.deployment : d,
          ),
          isLoading: false,
          successMessage: msg,
        }));

        void get().loadAuditLogs(workspaceId);
        return true;
      } else {
        set({ error: res.error.message, isLoading: false });
        return false;
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), isLoading: false });
      return false;
    }
  },

  rollback: async (workspaceId, deploymentId) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.deployment.rollback({ workspaceId, deploymentId });
      if (res.ok) {
        set((state) => ({
          deployments: [res.data.deployment, ...state.deployments],
          isLoading: false,
          successMessage: `Rollback completed! Environment restored to ${res.data.deployment.productionUrl || res.data.deployment.previewUrl || "previous state"}.`,
        }));
        void get().loadAuditLogs(workspaceId);
        return true;
      } else {
        set({ error: res.error.message, isLoading: false });
        return false;
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), isLoading: false });
      return false;
    }
  },

  setActiveTab: (activeTab) => set({ activeTab }),
  setConnectModalOpen: (isConnectModalOpen) => set({ isConnectModalOpen }),
  setDeployModalOpen: (isDeployModalOpen) => set({ isDeployModalOpen }),
  setSelectedDeployment: (selectedDeployment) => set({ selectedDeployment }),
  clearMessages: () => set({ error: null, successMessage: null }),
}));
