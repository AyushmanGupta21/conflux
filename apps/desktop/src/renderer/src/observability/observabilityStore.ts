import { create } from "zustand";
import type {
  ObservabilityConnection,
  ObservabilityIncident,
  ObservabilityProviderType,
  IncidentStatus,
} from "@conflux/ipc";

interface ObservabilityState {
  connections: ObservabilityConnection[];
  incidents: ObservabilityIncident[];
  selectedIncident: ObservabilityIncident | null;
  activeTab: "incidents" | "traces" | "metrics" | "performance" | "accounts";
  providerFilter: ObservabilityProviderType | "all";
  statusFilter: IncidentStatus | "all";
  searchQuery: string;
  isLoading: boolean;
  isDetailModalOpen: boolean;
  isConnectModalOpen: boolean;
  error: string | null;
  successMessage: string | null;

  // Actions
  loadConnections: (workspaceId: string) => Promise<void>;
  connectAccount: (
    workspaceId: string,
    params: {
      provider: ObservabilityProviderType;
      name: string;
      token: string;
      instanceUrl?: string | undefined;
      organization?: string | undefined;
      project?: string | undefined;
    },
  ) => Promise<boolean>;
  disconnectAccount: (workspaceId: string, connectionId: string) => Promise<boolean>;
  testConnection: (workspaceId: string, connectionId: string) => Promise<{ ok: boolean; message?: string | undefined }>;
  loadIncidents: (workspaceId: string) => Promise<void>;
  selectIncident: (workspaceId: string, incidentId: string) => Promise<void>;
  updateIncidentStatus: (workspaceId: string, incidentId: string, status: IncidentStatus) => Promise<boolean>;
  importIncidentToTask: (workspaceId: string, incidentId: string, taskTitle?: string | undefined) => Promise<string | null>;

  setActiveTab: (tab: "incidents" | "traces" | "metrics" | "performance" | "accounts") => void;
  setProviderFilter: (filter: ObservabilityProviderType | "all") => void;
  setStatusFilter: (filter: IncidentStatus | "all") => void;
  setSearchQuery: (query: string) => void;
  setDetailModalOpen: (open: boolean) => void;
  setConnectModalOpen: (open: boolean) => void;
  clearMessages: () => void;
}

export const useObservabilityStore = create<ObservabilityState>((set, get) => ({
  connections: [],
  incidents: [],
  selectedIncident: null,
  activeTab: "incidents",
  providerFilter: "all",
  statusFilter: "all",
  searchQuery: "",
  isLoading: false,
  isDetailModalOpen: false,
  isConnectModalOpen: false,
  error: null,
  successMessage: null,

  loadConnections: async (workspaceId) => {
    try {
      const res = await window.conflux.observability.listConnections({ workspaceId });
      if (res.ok) {
        set({ connections: res.data.connections });
      } else {
        set({ error: res.error.message });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  connectAccount: async (workspaceId, params) => {
    set({ isLoading: true, error: null, successMessage: null });
    try {
      const res = await window.conflux.observability.connectAccount({
        workspaceId,
        ...params,
      });

      if (res.ok) {
        set((state) => ({
          connections: [...state.connections, res.data.connection],
          isLoading: false,
          isConnectModalOpen: false,
          successMessage: `Connected ${params.provider} account "${params.name}" successfully`,
        }));
        // Reload incidents for newly added account
        void get().loadIncidents(workspaceId);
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
      const res = await window.conflux.observability.disconnectAccount({ workspaceId, connectionId });
      if (res.ok && res.data.success) {
        set((state) => ({
          connections: state.connections.filter((c) => c.connectionId !== connectionId),
          incidents: state.incidents.filter((i) => i.connectionId !== connectionId),
          successMessage: "Account disconnected successfully",
        }));
        return true;
      } else {
        set({ error: res.ok ? "Failed to disconnect account" : res.error.message });
        return false;
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  },

  testConnection: async (workspaceId, connectionId) => {
    try {
      const res = await window.conflux.observability.testConnection({ workspaceId, connectionId });
      if (res.ok) {
        return res.data;
      }
      return { ok: false, message: res.error.message };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  },

  loadIncidents: async (workspaceId) => {
    set({ isLoading: true, error: null });
    try {
      const { providerFilter, statusFilter, searchQuery } = get();
      const res = await window.conflux.observability.listIncidents({
        workspaceId,
        ...(providerFilter !== "all" ? { provider: providerFilter } : {}),
        ...(statusFilter !== "all" ? { status: statusFilter } : {}),
        ...(searchQuery.trim() ? { query: searchQuery.trim() } : {}),
      });

      if (res.ok) {
        set({ incidents: res.data.incidents, isLoading: false });
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), isLoading: false });
    }
  },

  selectIncident: async (workspaceId, incidentId) => {
    try {
      const res = await window.conflux.observability.getIncident({ workspaceId, incidentId });
      if (res.ok) {
        set((state) => ({
          selectedIncident: res.data.incident,
          isDetailModalOpen: true,
          incidents: state.incidents.map((i) => (i.incidentId === incidentId ? res.data.incident : i)),
        }));
      } else {
        set({ error: res.error.message });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  updateIncidentStatus: async (workspaceId, incidentId, status) => {
    try {
      const res = await window.conflux.observability.updateIncidentStatus({
        workspaceId,
        incidentId,
        status,
      });

      if (res.ok && res.data.success) {
        const updated = res.data.incident;
        set((state) => ({
          incidents: state.incidents.map((i) => (i.incidentId === incidentId ? updated : i)),
          selectedIncident: state.selectedIncident?.incidentId === incidentId ? updated : state.selectedIncident,
          successMessage: `Incident updated to ${status}`,
        }));
        return true;
      } else {
        set({ error: res.ok ? "Failed to update status" : res.error.message });
        return false;
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  },

  importIncidentToTask: async (workspaceId, incidentId, taskTitle) => {
    set({ error: null, successMessage: null });
    try {
      const res = await window.conflux.observability.importIncidentToTask({
        workspaceId,
        incidentId,
        taskTitle,
      });

      if (res.ok && res.data.success) {
        set((state) => ({
          incidents: state.incidents.map((i) =>
            i.incidentId === incidentId ? { ...i, importedTaskId: res.data.taskId } : i,
          ),
          selectedIncident:
            state.selectedIncident?.incidentId === incidentId
              ? { ...state.selectedIncident, importedTaskId: res.data.taskId }
              : state.selectedIncident,
          successMessage: `Created Conflux task: "${res.data.taskTitle}" and ingested into Agent Context`,
        }));
        return res.data.taskId;
      } else {
        set({ error: res.ok ? "Failed to import incident" : res.error.message });
        return null;
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  },

  setActiveTab: (activeTab) => set({ activeTab }),
  setProviderFilter: (providerFilter) => set({ providerFilter }),
  setStatusFilter: (statusFilter) => set({ statusFilter }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  setDetailModalOpen: (isDetailModalOpen) => set({ isDetailModalOpen }),
  setConnectModalOpen: (isConnectModalOpen) => set({ isConnectModalOpen }),
  clearMessages: () => set({ error: null, successMessage: null }),
}));
