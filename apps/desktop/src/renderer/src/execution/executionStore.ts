import { create } from "zustand";
import type {
  ExecutionPlacementDecision,
  WorkspacePlacementPolicy,
  ExecutionPlacementMode,
} from "@conflux/ipc";

export interface UpdatePolicyParams {
  defaultMode?: ExecutionPlacementMode | undefined;
  strictPrivacy?: boolean | undefined;
  maxLocalCpuPercent?: number | undefined;
  maxLocalMemoryMb?: number | undefined;
  preferGpuRemote?: boolean | undefined;
  allowFallbacks?: boolean | undefined;
}

export interface SimulatePlacementParams {
  runId?: string | undefined;
  agentId?: string | undefined;
  workspaceId?: string | undefined;
  requiredCapabilities?: string[] | undefined;
  requiredTools?: string[] | undefined;
  isInteractive?: boolean | undefined;
  filesToAccess?: string[] | undefined;
  estimatedDurationSec?: number | undefined;
}

export interface ExecutionStoreState {
  policy: WorkspacePlacementPolicy | null;
  decisions: ExecutionPlacementDecision[];
  simulatedDecision: ExecutionPlacementDecision | null;
  isPolicyModalOpen: boolean;
  isLoading: boolean;
  isSimulating: boolean;
  error: string | null;
  successMessage: string | null;

  // Actions
  loadPolicy: (workspaceId: string) => Promise<void>;
  updatePolicy: (workspaceId: string, updates: UpdatePolicyParams) => Promise<boolean>;
  loadDecisions: (limit?: number) => Promise<void>;
  simulatePlacement: (params: SimulatePlacementParams) => Promise<ExecutionPlacementDecision | null>;
  setPolicyModalOpen: (open: boolean) => void;
  clearMessages: () => void;
}

export const useExecutionStore = create<ExecutionStoreState>((set, get) => ({
  policy: null,
  decisions: [],
  simulatedDecision: null,
  isPolicyModalOpen: false,
  isLoading: false,
  isSimulating: false,
  error: null,
  successMessage: null,

  loadPolicy: async (workspaceId: string) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.execution.getPolicy({ workspaceId });
      if (res.ok) {
        set({ policy: res.data.policy, isLoading: false });
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: (err as Error).message, isLoading: false });
    }
  },

  updatePolicy: async (workspaceId: string, updates: UpdatePolicyParams) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.execution.updatePolicy({
        workspaceId,
        ...updates,
      });
      if (res.ok) {
        set({
          policy: res.data.policy,
          isLoading: false,
          successMessage: "Execution placement policy updated successfully",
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

  loadDecisions: async (limit = 20) => {
    try {
      const res = await window.conflux.execution.listPlacementHistory({ limit });
      if (res.ok) {
        set({ decisions: res.data.decisions });
      }
    } catch (err) {
      console.error("[executionStore] loadDecisions failed:", err);
    }
  },

  simulatePlacement: async (params: SimulatePlacementParams) => {
    set({ isSimulating: true, error: null });
    try {
      const { runId: pRunId, agentId: pAgentId, ...rest } = params;
      const runId = pRunId || `sim-${Date.now()}`;
      const agentId = pAgentId || "agent-sim";
      const res = await window.conflux.execution.evaluatePlacement({
        ...rest,
        runId,
        agentId,
      });
      if (res.ok) {
        set({
          simulatedDecision: res.data.decision,
          isSimulating: false,
          successMessage: `Placement evaluated: ${res.data.decision.actualMode.toUpperCase()} (${res.data.decision.explanation})`,
        });
        // refresh history
        void get().loadDecisions();
        return res.data.decision;
      } else {
        set({ error: res.error.message, isSimulating: false });
        return null;
      }
    } catch (err) {
      set({ error: (err as Error).message, isSimulating: false });
      return null;
    }
  },

  setPolicyModalOpen: (open: boolean) => {
    set({ isPolicyModalOpen: open });
  },

  clearMessages: () => {
    set({ error: null, successMessage: null });
  },
}));
