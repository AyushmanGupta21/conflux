import { create } from "zustand";
import type {
  AgentCheckpoint,
  AgentTrackedProcess,
  RecoveryStatus,
} from "@conflux/ipc";

export interface RecoveryStoreState {
  checkpoints: AgentCheckpoint[];
  selectedCheckpoint: AgentCheckpoint | null;
  orphanProcesses: AgentTrackedProcess[];
  recoveryStatus: RecoveryStatus;
  selectedRunId: string | null;
  isModalOpen: boolean;
  isLoading: boolean;
  error: string | null;
  successMessage: string | null;

  // Actions
  loadCheckpoints: (runId: string) => Promise<void>;
  loadOrphanProcesses: (runId?: string | undefined) => Promise<void>;
  loadRecoveryStatus: (workspaceId?: string | undefined) => Promise<void>;
  resumeFromCheckpoint: (runId: string, checkpointId: string) => Promise<boolean>;
  resumeInterruptedRun: (runId: string) => Promise<boolean>;
  reapOrphans: (pid?: number | undefined) => Promise<boolean>;
  setSelectedRunId: (runId: string | null) => void;
  setModalOpen: (open: boolean) => void;
  clearMessages: () => void;
}

export const useRecoveryStore = create<RecoveryStoreState>((set, get) => ({
  checkpoints: [],
  selectedCheckpoint: null,
  orphanProcesses: [],
  recoveryStatus: {
    interruptedRunsCount: 0,
    orphanProcessesCount: 0,
    totalCheckpointsCount: 0,
  },
  selectedRunId: null,
  isModalOpen: false,
  isLoading: false,
  error: null,
  successMessage: null,

  loadCheckpoints: async (runId: string) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.recovery.listCheckpoints({ runId });
      if (res.ok) {
        set({ checkpoints: res.data.checkpoints, isLoading: false });
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: (err as Error).message, isLoading: false });
    }
  },

  loadOrphanProcesses: async (runId?: string | undefined) => {
    try {
      const res = await window.conflux.recovery.listOrphanProcesses(runId ? { runId } : {});
      if (res.ok) {
        set({ orphanProcesses: res.data.processes });
      }
    } catch {}
  },

  loadRecoveryStatus: async (workspaceId?: string | undefined) => {
    try {
      const res = await window.conflux.recovery.getStatus(workspaceId ? { workspaceId } : {});
      if (res.ok) {
        set({ recoveryStatus: res.data.status });
      }
    } catch {}
  },

  resumeFromCheckpoint: async (runId: string, checkpointId: string) => {
    set({ isLoading: true, error: null, successMessage: null });
    try {
      const res = await window.conflux.recovery.resumeFromCheckpoint({ runId, checkpointId });
      if (res.ok) {
        set({
          isLoading: false,
          successMessage: res.data.message,
        });
        await get().loadCheckpoints(runId);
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

  resumeInterruptedRun: async (runId: string) => {
    set({ isLoading: true, error: null, successMessage: null });
    try {
      const res = await window.conflux.recovery.resumeInterruptedRun({ runId });
      if (res.ok) {
        set({
          isLoading: false,
          successMessage: res.data.message,
        });
        await get().loadCheckpoints(runId);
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

  reapOrphans: async (pid?: number | undefined) => {
    set({ isLoading: true, error: null, successMessage: null });
    try {
      const res = await window.conflux.recovery.reapOrphans(pid ? { pid } : {});
      if (res.ok) {
        set({
          isLoading: false,
          successMessage: `Reaped ${res.data.reapedCount} orphaned process(es).`,
        });
        await get().loadOrphanProcesses();
        await get().loadRecoveryStatus();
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

  setSelectedRunId: (runId: string | null) => set({ selectedRunId: runId }),
  setModalOpen: (open: boolean) => set({ isModalOpen: open }),
  clearMessages: () => set({ error: null, successMessage: null }),
}));
