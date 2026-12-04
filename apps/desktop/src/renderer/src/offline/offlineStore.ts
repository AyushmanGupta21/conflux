import { create } from "zustand";
import type {
  OfflineStatusSummary,
  OfflineMutation,
  ConnectivityState,
} from "@conflux/ipc";

export interface OfflineStoreState {
  status: OfflineStatusSummary;
  mutations: OfflineMutation[];
  isModalOpen: boolean;
  isLoading: boolean;
  error: string | null;
  successMessage: string | null;

  // Actions
  loadStatus: (workspaceId?: string | undefined) => Promise<void>;
  loadMutations: (workspaceId?: string | undefined) => Promise<void>;
  setSimulatedStatus: (connectivity: ConnectivityState | null) => Promise<void>;
  queueMutation: (input: {
    workspaceId: string;
    entityType: string;
    action: string;
    payloadJson: string;
  }) => Promise<boolean>;
  retryMutation: (mutationId: string) => Promise<boolean>;
  discardMutation: (mutationId: string) => Promise<boolean>;
  triggerSync: (workspaceId?: string | undefined) => Promise<boolean>;
  setModalOpen: (open: boolean) => void;
  clearMessages: () => void;
}

export const useOfflineStore = create<OfflineStoreState>((set, get) => ({
  status: {
    connectivity: "online",
    isSimulated: false,
    projectMode: "full",
    pendingMutationCount: 0,
    conflictCount: 0,
    policy: {
      valid: true,
      cachedAt: 0,
      expiresAt: 0,
      downgraded: false,
      ttlRemainingMs: 86400000,
      maxOfflineDurationMs: 86400000,
    },
  },
  mutations: [],
  isModalOpen: false,
  isLoading: false,
  error: null,
  successMessage: null,

  loadStatus: async (workspaceId?: string | undefined) => {
    try {
      const res = await window.conflux.offline.getStatus(workspaceId ? { workspaceId } : {});
      if (res.ok) {
        set({ status: res.data.status });
      }
    } catch {}
  },

  loadMutations: async (workspaceId?: string | undefined) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.offline.listMutations(workspaceId ? { workspaceId } : {});
      if (res.ok) {
        set({ mutations: res.data.mutations, isLoading: false });
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: (err as Error).message, isLoading: false });
    }
  },

  setSimulatedStatus: async (connectivity: ConnectivityState | null) => {
    try {
      const res = await window.conflux.offline.setSimulatedStatus({ connectivity });
      if (res.ok) {
        set((state) => ({
          status: {
            ...state.status,
            connectivity: res.data.connectivity,
            isSimulated: res.data.isSimulated,
          },
        }));
        await get().loadStatus();
      }
    } catch {}
  },

  queueMutation: async (input) => {
    set({ isLoading: true, error: null, successMessage: null });
    try {
      const res = await window.conflux.offline.queueMutation(input);
      if (res.ok) {
        set({
          isLoading: false,
          successMessage: `Queued ${input.action} offline.`,
        });
        await get().loadStatus(input.workspaceId);
        await get().loadMutations(input.workspaceId);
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

  retryMutation: async (mutationId: string) => {
    set({ isLoading: true, error: null, successMessage: null });
    try {
      const res = await window.conflux.offline.retryMutation({ mutationId });
      if (res.ok) {
        set({
          isLoading: false,
          successMessage: res.data.message,
        });
        await get().loadMutations();
        await get().loadStatus();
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

  discardMutation: async (mutationId: string) => {
    set({ isLoading: true, error: null, successMessage: null });
    try {
      const res = await window.conflux.offline.discardMutation({ mutationId });
      if (res.ok) {
        set({
          isLoading: false,
          successMessage: "Mutation discarded.",
        });
        await get().loadMutations();
        await get().loadStatus();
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

  triggerSync: async (workspaceId?: string | undefined) => {
    set({ isLoading: true, error: null, successMessage: null });
    try {
      const res = await window.conflux.offline.triggerSync(workspaceId ? { workspaceId } : {});
      if (res.ok) {
        set({
          isLoading: false,
          successMessage: res.data.message,
        });
        await get().loadMutations(workspaceId);
        await get().loadStatus(workspaceId);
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

  setModalOpen: (open: boolean) => {
    set({ isModalOpen: open });
  },

  clearMessages: () => {
    set({ error: null, successMessage: null });
  },
}));
