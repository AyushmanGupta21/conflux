import { create } from "zustand";
import type {
  AgentResourceBudget,
  AgentResourceUsage,
  ResourceBudgetViolation,
  AgentQueueItem,
} from "@conflux/ipc";

export interface UpdateBudgetParams {
  maxCpuPercent?: number | undefined;
  maxMemoryMb?: number | undefined;
  maxProcesses?: number | undefined;
  maxToolCalls?: number | undefined;
  runtimeTimeoutMs?: number | undefined;
  maxNetworkRequests?: number | undefined;
  maxDiskWriteBytes?: number | undefined;
}

export interface ResourceStoreState {
  budget: AgentResourceBudget | null;
  currentUsage: AgentResourceUsage | null;
  queueStatus: {
    activeRunsCount: number;
    queuedRunsCount: number;
    maxConcurrent: number;
    items: AgentQueueItem[];
  };
  violations: ResourceBudgetViolation[];
  isModalOpen: boolean;
  isLoading: boolean;
  error: string | null;
  successMessage: string | null;

  // Actions
  loadBudget: (scopeType: "workspace" | "run", scopeId: string) => Promise<void>;
  updateBudget: (scopeType: "workspace" | "run", scopeId: string, updates: UpdateBudgetParams) => Promise<boolean>;
  loadQueueStatus: (workspaceId?: string) => Promise<void>;
  cancelQueuedRun: (queueItemId: string, reason?: string) => Promise<boolean>;
  loadViolations: (runId?: string, limit?: number) => Promise<void>;
  loadRunUsage: (runId: string) => Promise<void>;
  setModalOpen: (open: boolean) => void;
  clearMessages: () => void;
}

export const useResourceStore = create<ResourceStoreState>((set, get) => ({
  budget: null,
  currentUsage: null,
  queueStatus: {
    activeRunsCount: 0,
    queuedRunsCount: 0,
    maxConcurrent: 3,
    items: [],
  },
  violations: [],
  isModalOpen: false,
  isLoading: false,
  error: null,
  successMessage: null,

  loadBudget: async (scopeType, scopeId) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.resource.getBudget({ scopeType, scopeId });
      if (res.ok) {
        set({ budget: res.data.budget, isLoading: false });
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: (err as Error).message, isLoading: false });
    }
  },

  updateBudget: async (scopeType, scopeId, updates) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.resource.setBudget({
        scopeType,
        scopeId,
        ...updates,
      });
      if (res.ok) {
        set({
          budget: res.data.budget,
          isLoading: false,
          successMessage: "Agent resource budget saved successfully",
        });
        return true;
      } else {
        set({ error: res.error.message, isLoading: false });
        return false;
      }
    } catch (err) {
      set({ error: (err as Error).message, isLoading: false });
      return false;
    }
  },

  loadQueueStatus: async (workspaceId) => {
    try {
      const res = await window.conflux.resource.getQueueStatus(
        workspaceId ? { workspaceId } : {}
      );
      if (res.ok) {
        set({ queueStatus: res.data });
      }
    } catch (err) {
      console.error("[resourceStore] loadQueueStatus failed:", err);
    }
  },

  cancelQueuedRun: async (queueItemId, reason) => {
    try {
      const res = await window.conflux.resource.cancelQueuedRun({
        queueItemId,
        ...(reason !== undefined ? { reason } : {}),
      });
      if (res.ok && res.data.success) {
        void get().loadQueueStatus();
        return true;
      }
      return false;
    } catch (err) {
      set({ error: (err as Error).message });
      return false;
    }
  },

  loadViolations: async (runId, limit = 50) => {
    try {
      const res = await window.conflux.resource.listViolations({
        ...(runId !== undefined ? { runId } : {}),
        limit,
      });
      if (res.ok) {
        set({ violations: res.data.violations });
      }
    } catch (err) {
      console.error("[resourceStore] loadViolations failed:", err);
    }
  },

  loadRunUsage: async (runId) => {
    try {
      const res = await window.conflux.resource.getRunUsage({ runId });
      if (res.ok) {
        set({
          currentUsage: res.data.usage,
          ...(res.data.budget ? { budget: res.data.budget } : {}),
        });
      }
    } catch (err) {
      console.error("[resourceStore] loadRunUsage failed:", err);
    }
  },

  setModalOpen: (open: boolean) => {
    set({ isModalOpen: open });
  },

  clearMessages: () => {
    set({ error: null, successMessage: null });
  },
}));
