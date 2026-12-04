import { create } from "zustand";
import type { CiPipelineRun, CiProviderType } from "@conflux/ipc";

export interface CiState {
  runs: CiPipelineRun[];
  activeRun: CiPipelineRun | null;
  selectedJobId: string | null;
  jobLogs: Record<string, { content: string; isTruncated: boolean }>;
  isLoading: boolean;
  isTriggering: boolean;
  isLogModalOpen: boolean;
  isTriggerModalOpen: boolean;
  error: string | null;
  successMessage: string | null;

  loadRuns: (
    workspaceId: string,
    options?: { commitSha?: string | undefined; branch?: string | undefined; limit?: number | undefined } | undefined,
  ) => Promise<void>;
  trigger: (
    workspaceId: string,
    provider: CiProviderType,
    workflowOrPipelineId: string,
    branch: string,
    inputs?: Record<string, string> | undefined,
  ) => Promise<CiPipelineRun | null>;
  selectRun: (workspaceId: string, runId: string) => Promise<void>;
  cancelRun: (workspaceId: string, runId: string) => Promise<boolean>;
  fetchJobLogs: (workspaceId: string, runId: string, jobId: string) => Promise<void>;
  mapToVerification: (workspaceId: string, runId: string) => Promise<boolean>;
  setLogModalOpen: (open: boolean) => void;
  setTriggerModalOpen: (open: boolean) => void;
  setSelectedJobId: (jobId: string | null) => void;
  clearMessages: () => void;
}

export const useCiStore = create<CiState>((set, get) => ({
  runs: [],
  activeRun: null,
  selectedJobId: null,
  jobLogs: {},
  isLoading: false,
  isTriggering: false,
  isLogModalOpen: false,
  isTriggerModalOpen: false,
  error: null,
  successMessage: null,

  loadRuns: async (workspaceId, options) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.ci.listRuns({
        workspaceId,
        ...(options?.commitSha ? { commitSha: options.commitSha } : {}),
        ...(options?.branch ? { branch: options.branch } : {}),
        ...(options?.limit ? { limit: options.limit } : {}),
      });

      if (res.ok) {
        set({ runs: res.data.runs, isLoading: false });
        if (!get().activeRun && res.data.runs[0]) {
          set({ activeRun: res.data.runs[0] });
        }
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), isLoading: false });
    }
  },

  trigger: async (workspaceId, provider, workflowOrPipelineId, branch, inputs) => {
    set({ isTriggering: true, error: null, successMessage: null });
    try {
      const res = await window.conflux.ci.trigger({
        workspaceId,
        provider,
        workflowOrPipelineId,
        branch,
        ...(inputs ? { inputs } : {}),
      });

      if (res.ok) {
        const newRun = res.data.run;
        set((state) => ({
          runs: [newRun, ...state.runs],
          activeRun: newRun,
          isTriggering: false,
          isTriggerModalOpen: false,
          successMessage: `Triggered CI pipeline: ${workflowOrPipelineId} (${provider})`,
        }));
        return newRun;
      } else {
        set({ error: res.error.message, isTriggering: false });
        return null;
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), isTriggering: false });
      return null;
    }
  },

  selectRun: async (workspaceId, runId) => {
    try {
      const res = await window.conflux.ci.getRun({ workspaceId, runId });
      if (res.ok) {
        const updated = res.data.run;
        set((state) => ({
          activeRun: updated,
          runs: state.runs.map((r) => (r.runId === updated.runId ? updated : r)),
        }));
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  cancelRun: async (workspaceId, runId) => {
    set({ error: null });
    try {
      const res = await window.conflux.ci.cancel({ workspaceId, runId });
      if (res.ok && res.data.success) {
        set((state) => ({
          runs: state.runs.map((r) =>
            r.runId === runId ? { ...r, status: "cancelled", conclusion: "cancelled" } : r,
          ),
          activeRun:
            state.activeRun?.runId === runId
              ? { ...state.activeRun, status: "cancelled", conclusion: "cancelled" }
              : state.activeRun,
          successMessage: "Cancelled CI run",
        }));
        return true;
      } else {
        set({ error: res.ok ? "Cancel failed" : res.error.message });
        return false;
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  },

  fetchJobLogs: async (workspaceId, runId, jobId) => {
    set({ selectedJobId: jobId, isLogModalOpen: true, error: null });
    try {
      const res = await window.conflux.ci.getJobLogs({ workspaceId, runId, jobId });
      if (res.ok) {
        set((state) => ({
          jobLogs: {
            ...state.jobLogs,
            [jobId]: { content: res.data.content, isTruncated: res.data.isTruncated },
          },
        }));
      } else {
        set({ error: res.error.message });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  mapToVerification: async (workspaceId, runId) => {
    set({ error: null, successMessage: null });
    try {
      const res = await window.conflux.ci.mapToVerification({ workspaceId, runId });
      if (res.ok && res.data.success) {
        set({
          successMessage: `Mapped CI outcome to local verification graph (${res.data.status})`,
        });
        return true;
      } else {
        set({ error: res.ok ? "Failed to map to verification" : res.error.message });
        return false;
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  },

  setLogModalOpen: (open) => set({ isLogModalOpen: open }),
  setTriggerModalOpen: (open) => set({ isTriggerModalOpen: open }),
  setSelectedJobId: (jobId) => set({ selectedJobId: jobId }),
  clearMessages: () => set({ error: null, successMessage: null }),
}));
