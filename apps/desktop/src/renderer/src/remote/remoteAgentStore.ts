import { create } from "zustand";
import type {
  RemoteRunner,
  RemoteCapabilityLease,
  RemoteRunResult,
  RemoteRunnerEnvironment,
} from "@conflux/ipc";

export interface RegisterRunnerParams {
  name: string;
  tags?: string[];
  capabilities?: string[];
  environment?: RemoteRunnerEnvironment;
}

export interface RemoteAgentStoreState {
  runners: RemoteRunner[];
  selectedRunnerId: string | null;
  leases: RemoteCapabilityLease[];
  results: RemoteRunResult[];
  activeTab: "runners" | "leases" | "results";
  isLoading: boolean;
  error: string | null;
  successMessage: string | null;
  isRegisterModalOpen: boolean;
  newRunnerToken: string | null;

  // Actions
  loadRunners: () => Promise<void>;
  loadLeases: (runnerId?: string, runId?: string) => Promise<void>;
  loadResults: (runnerId?: string, runId?: string) => Promise<void>;
  registerRunner: (params: RegisterRunnerParams) => Promise<boolean>;
  unregisterRunner: (runnerId: string) => Promise<boolean>;
  drainRunner: (runnerId: string) => Promise<boolean>;
  revokeLease: (leaseId: string, reason?: string) => Promise<boolean>;
  setActiveTab: (tab: "runners" | "leases" | "results") => void;
  setSelectedRunnerId: (id: string | null) => void;
  setRegisterModalOpen: (open: boolean) => void;
  clearMessages: () => void;
}

export const useRemoteAgentStore = create<RemoteAgentStoreState>((set, get) => ({
  runners: [],
  selectedRunnerId: null,
  leases: [],
  results: [],
  activeTab: "runners",
  isLoading: false,
  error: null,
  successMessage: null,
  isRegisterModalOpen: false,
  newRunnerToken: null,

  loadRunners: async () => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.remoteAgent.listRunners({});
      if (res.ok) {
        set({ runners: res.data.runners, isLoading: false });
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: (err as Error).message, isLoading: false });
    }
  },

  loadLeases: async (runnerId?: string, runId?: string) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.remoteAgent.listLeases({
        ...(runnerId ? { runnerId } : {}),
        ...(runId ? { runId } : {}),
      });
      if (res.ok) {
        set({ leases: res.data.leases, isLoading: false });
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: (err as Error).message, isLoading: false });
    }
  },

  loadResults: async (runnerId?: string, runId?: string) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.remoteAgent.listExecutionResults({
        ...(runnerId ? { runnerId } : {}),
        ...(runId ? { runId } : {}),
      });
      if (res.ok) {
        set({ results: res.data.results, isLoading: false });
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: (err as Error).message, isLoading: false });
    }
  },

  registerRunner: async (params: RegisterRunnerParams) => {
    set({ isLoading: true, error: null, successMessage: null });
    try {
      const res = await window.conflux.remoteAgent.registerRunner(params);
      if (res.ok) {
        set((state) => ({
          runners: [res.data.runner, ...state.runners],
          newRunnerToken: res.data.token,
          successMessage: `Runner '${res.data.runner.name}' registered successfully. Copy the HMAC secret token now.`,
          isLoading: false,
        }));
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

  unregisterRunner: async (runnerId: string) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.remoteAgent.unregisterRunner({ runnerId });
      if (res.ok) {
        set((state) => ({
          runners: state.runners.filter((r) => r.id !== runnerId),
          selectedRunnerId: state.selectedRunnerId === runnerId ? null : state.selectedRunnerId,
          successMessage: "Runner unregistered successfully.",
          isLoading: false,
        }));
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

  drainRunner: async (runnerId: string) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.remoteAgent.drainRunner({ runnerId });
      if (res.ok) {
        set((state) => ({
          runners: state.runners.map((r) => (r.id === runnerId ? res.data.runner : r)),
          successMessage: `Runner '${res.data.runner.name}' is now draining.`,
          isLoading: false,
        }));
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

  revokeLease: async (leaseId: string, reason?: string) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.remoteAgent.revokeLease({
        leaseId,
        ...(reason ? { reason } : {}),
      });
      if (res.ok) {
        await get().loadLeases();
        set({ successMessage: "Capability lease revoked.", isLoading: false });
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

  setActiveTab: (tab: "runners" | "leases" | "results") => {
    set({ activeTab: tab });
    if (tab === "runners") {
      void get().loadRunners();
    } else if (tab === "leases") {
      void get().loadLeases();
    } else if (tab === "results") {
      void get().loadResults();
    }
  },

  setSelectedRunnerId: (id: string | null) => set({ selectedRunnerId: id }),
  setRegisterModalOpen: (open: boolean) => set({ isRegisterModalOpen: open, newRunnerToken: null }),
  clearMessages: () => set({ error: null, successMessage: null }),
}));
