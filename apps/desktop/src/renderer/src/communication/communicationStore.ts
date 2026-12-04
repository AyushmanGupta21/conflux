/**
 * Communication Zustand Store.
 * Manages webhook channel configurations, connection tests, and dispatch audit logs.
 */

import { create } from "zustand";
import type {
  CommunicationChannel,
  CommunicationDispatchLog,
  CommunicationEventType,
  CommunicationProviderType,
} from "@conflux/ipc";

export interface CommunicationState {
  channels: CommunicationChannel[];
  dispatches: CommunicationDispatchLog[];
  activeTab: "channels" | "dispatches";
  isLoading: boolean;
  isAddModalOpen: boolean;
  error: string | null;
  successMessage: string | null;
  testResults: Record<string, { ok: boolean; message?: string | undefined }>;

  // Actions
  loadChannels: (workspaceId: string) => Promise<void>;
  loadDispatches: (workspaceId: string) => Promise<void>;
  createChannel: (
    workspaceId: string,
    params: {
      provider: CommunicationProviderType;
      name: string;
      destinationUrl: string;
      enabledEvents: CommunicationEventType[];
    },
  ) => Promise<boolean>;
  deleteChannel: (workspaceId: string, channelId: string) => Promise<boolean>;
  testChannel: (
    workspaceId: string,
    channelId: string,
  ) => Promise<{ ok: boolean; message?: string | undefined }>;
  dispatchTestNotification: (
    workspaceId: string,
    eventType: CommunicationEventType,
  ) => Promise<boolean>;
  setActiveTab: (tab: "channels" | "dispatches") => void;
  setAddModalOpen: (open: boolean) => void;
  clearMessages: () => void;
}

export const useCommunicationStore = create<CommunicationState>((set, get) => ({
  channels: [],
  dispatches: [],
  activeTab: "channels",
  isLoading: false,
  isAddModalOpen: false,
  error: null,
  successMessage: null,
  testResults: {},

  loadChannels: async (workspaceId: string) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.communication.listChannels({ workspaceId });
      if (res.ok) {
        set({ channels: res.data.channels, isLoading: false });
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), isLoading: false });
    }
  },

  loadDispatches: async (workspaceId: string) => {
    try {
      const res = await window.conflux.communication.listDispatches({ workspaceId });
      if (res.ok) {
        set({ dispatches: res.data.dispatches });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  createChannel: async (workspaceId, params) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.communication.createChannel({
        workspaceId,
        provider: params.provider,
        name: params.name,
        destinationUrl: params.destinationUrl,
        enabledEvents: params.enabledEvents,
      });

      if (res.ok) {
        set((state) => ({
          channels: [res.data.channel, ...state.channels],
          isAddModalOpen: false,
          isLoading: false,
          successMessage: `Channel "${res.data.channel.name}" created successfully!`,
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

  deleteChannel: async (workspaceId, channelId) => {
    try {
      const res = await window.conflux.communication.deleteChannel({ workspaceId, channelId });
      if (res.ok && res.data.success) {
        set((state) => ({
          channels: state.channels.filter((c) => c.channelId !== channelId),
          successMessage: "Channel deleted successfully.",
        }));
        return true;
      } else {
        set({ error: res.ok ? "Failed to delete" : res.error.message });
        return false;
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  },

  testChannel: async (workspaceId, channelId) => {
    try {
      const res = await window.conflux.communication.testChannel({ workspaceId, channelId });
      if (res.ok) {
        set((state) => ({
          testResults: { ...state.testResults, [channelId]: res.data },
        }));
        // Reload channels to update status
        void get().loadChannels(workspaceId);
        void get().loadDispatches(workspaceId);
        return res.data;
      } else {
        const failure = { ok: false, message: res.error.message };
        set((state) => ({
          testResults: { ...state.testResults, [channelId]: failure },
        }));
        return failure;
      }
    } catch (err) {
      const failure = { ok: false, message: err instanceof Error ? err.message : String(err) };
      set((state) => ({
        testResults: { ...state.testResults, [channelId]: failure },
      }));
      return failure;
    }
  },

  dispatchTestNotification: async (workspaceId, eventType) => {
    try {
      const res = await window.conflux.communication.dispatchNotification({
        workspaceId,
        eventType,
        title: `Manual Test Dispatch: ${eventType}`,
        description: `This is a test notification dispatched from Conflux Desktop UI for event: ${eventType}`,
        severity: "medium",
        fields: [
          { label: "Triggered By", value: "Desktop UI" },
          { label: "Timestamp", value: new Date().toISOString() },
        ],
      });

      if (res.ok) {
        set({
          successMessage: `Dispatched to ${res.data.deliveredCount} channel(s) (${res.data.failedCount} failed)`,
        });
        void get().loadDispatches(workspaceId);
        return true;
      } else {
        set({ error: res.error.message });
        return false;
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  },

  setActiveTab: (activeTab) => set({ activeTab }),
  setAddModalOpen: (isAddModalOpen) => set({ isAddModalOpen }),
  clearMessages: () => set({ error: null, successMessage: null }),
}));
