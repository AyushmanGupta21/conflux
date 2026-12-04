import { create } from "zustand";
import type {
  IssueConnection,
  ExternalProject,
  ExternalIssue,
  ConfluxTask,
  IssueStatus,
  IssuePriority,
  IssueProviderType,
  IssueAuthType,
  IssueSyncDirection,
  IssueSyncResult,
} from "@conflux/ipc";

export interface IssueState {
  connections: IssueConnection[];
  selectedConnectionId: string | null;
  projects: ExternalProject[];
  selectedProjectKey: string | null;
  searchResults: ExternalIssue[];
  tasks: ConfluxTask[];
  taskFilterStatus: IssueStatus | "all";
  isLoading: boolean;
  isSearching: boolean;
  syncingTaskId: string | null;
  error: string | null;
  successMessage: string | null;
  isConnectModalOpen: boolean;

  loadConnections: () => Promise<void>;
  selectConnection: (connectionId: string | null) => Promise<void>;
  connect: (payload: {
    provider: IssueProviderType;
    name: string;
    baseUrl: string;
    authType: IssueAuthType;
    token: string;
    emailOrUsername?: string | undefined;
  }) => Promise<boolean>;
  disconnect: (connectionId: string) => Promise<boolean>;
  testConnection: (connectionId: string) => Promise<{ ok: boolean; message?: string | undefined }>;
  loadProjects: (connectionId: string) => Promise<void>;
  searchIssues: (
    connectionId: string,
    projectKey?: string | undefined,
    query?: string | undefined,
    status?: string | undefined,
  ) => Promise<void>;
  loadTasks: (workspaceId: string, status?: IssueStatus | undefined) => Promise<void>;
  importTask: (params: {
    workspaceId: string;
    connectionId: string;
    externalIssueId: string;
    syncDirection?: IssueSyncDirection | undefined;
  }) => Promise<ConfluxTask | null>;
  updateTask: (params: {
    workspaceId: string;
    taskId: string;
    status?: IssueStatus | undefined;
    title?: string | undefined;
    description?: string | undefined;
    priority?: IssuePriority | undefined;
    syncToExternal?: boolean | undefined;
  }) => Promise<ConfluxTask | null>;
  syncStatus: (workspaceId: string, taskId?: string | undefined) => Promise<IssueSyncResult | null>;
  setTaskFilterStatus: (status: IssueStatus | "all") => void;
  setSelectedProjectKey: (key: string | null) => void;
  setConnectModalOpen: (open: boolean) => void;
  clearMessages: () => void;
}

export const useIssueStore = create<IssueState>((set, get) => ({
  connections: [],
  selectedConnectionId: null,
  projects: [],
  selectedProjectKey: null,
  searchResults: [],
  tasks: [],
  taskFilterStatus: "all",
  isLoading: false,
  isSearching: false,
  syncingTaskId: null,
  error: null,
  successMessage: null,
  isConnectModalOpen: false,

  loadConnections: async () => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.issues.listConnections({});
      if (res.ok) {
        const conns = res.data.connections;
        const currentSelected = get().selectedConnectionId;
        const stillExists = conns.some((c) => c.id === currentSelected);
        const nextSelected = stillExists ? currentSelected : (conns[0]?.id ?? null);
        set({ connections: conns, selectedConnectionId: nextSelected, isLoading: false });
        if (nextSelected && nextSelected !== currentSelected) {
          void get().loadProjects(nextSelected);
        }
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), isLoading: false });
    }
  },

  selectConnection: async (connectionId: string | null) => {
    set({ selectedConnectionId: connectionId, projects: [], searchResults: [], selectedProjectKey: null });
    if (connectionId) {
      await get().loadProjects(connectionId);
    }
  },

  connect: async (payload) => {
    set({ isLoading: true, error: null, successMessage: null });
    try {
      const res = await window.conflux.issues.connect({
        provider: payload.provider,
        name: payload.name,
        baseUrl: payload.baseUrl,
        authType: payload.authType,
        token: payload.token,
        ...(payload.emailOrUsername ? { emailOrUsername: payload.emailOrUsername } : {}),
      });
      if (res.ok) {
        set({
          successMessage: `Connected to ${payload.name} (${payload.provider})`,
          isConnectModalOpen: false,
          isLoading: false,
        });
        await get().loadConnections();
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

  disconnect: async (connectionId: string) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.issues.disconnect({ connectionId });
      if (res.ok) {
        set({ successMessage: "Disconnected issue provider", isLoading: false });
        await get().loadConnections();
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

  testConnection: async (connectionId: string) => {
    try {
      const res = await window.conflux.issues.testConnection({ connectionId });
      if (res.ok) {
        return { ok: res.data.ok, message: res.data.message };
      }
      return { ok: false, message: res.error.message };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  },

  loadProjects: async (connectionId: string) => {
    try {
      const res = await window.conflux.issues.listProjects({ connectionId });
      if (res.ok) {
        set({ projects: res.data.projects });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  searchIssues: async (connectionId, projectKey, query, status) => {
    set({ isSearching: true, error: null });
    try {
      const res = await window.conflux.issues.searchIssues({
        connectionId,
        ...(projectKey ? { projectKey } : {}),
        ...(query ? { query } : {}),
        ...(status ? { status } : {}),
        limit: 50,
      });
      if (res.ok) {
        set({ searchResults: res.data.issues, isSearching: false });
      } else {
        set({ error: res.error.message, isSearching: false });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), isSearching: false });
    }
  },

  loadTasks: async (workspaceId: string, status) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.issues.listTasks({
        workspaceId,
        ...(status ? { status } : {}),
      });
      if (res.ok) {
        set({ tasks: res.data.tasks, isLoading: false });
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), isLoading: false });
    }
  },

  importTask: async (params) => {
    set({ isLoading: true, error: null, successMessage: null });
    try {
      const res = await window.conflux.issues.importTask(params);
      if (res.ok) {
        set({
          successMessage: `Imported task: ${res.data.task.title}`,
          isLoading: false,
        });
        await get().loadTasks(params.workspaceId);
        return res.data.task;
      } else {
        set({ error: res.error.message, isLoading: false });
        return null;
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), isLoading: false });
      return null;
    }
  },

  updateTask: async (params) => {
    set({ error: null });
    try {
      const res = await window.conflux.issues.updateTask(params);
      if (res.ok) {
        const updated = res.data.task;
        set((state) => ({
          tasks: state.tasks.map((t) => (t.taskId === updated.taskId ? updated : t)),
          successMessage: `Updated task ${updated.title}`,
        }));
        return updated;
      } else {
        set({ error: res.error.message });
        return null;
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  },

  syncStatus: async (workspaceId: string, taskId?: string) => {
    set({ syncingTaskId: taskId ?? "all", error: null });
    try {
      const res = await window.conflux.issues.syncStatus({
        workspaceId,
        ...(taskId ? { taskId } : {}),
      });
      if (res.ok) {
        const result = res.data.result;
        set({
          syncingTaskId: null,
          successMessage: `Sync completed (inbound: ${result.syncedInbound}, outbound: ${result.syncedOutbound}, conflicts: ${result.conflicts})`,
        });
        await get().loadTasks(workspaceId);
        return result;
      } else {
        set({ syncingTaskId: null, error: res.error.message });
        return null;
      }
    } catch (err) {
      set({ syncingTaskId: null, error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  },

  setTaskFilterStatus: (status) => set({ taskFilterStatus: status }),
  setSelectedProjectKey: (key) => set({ selectedProjectKey: key }),
  setConnectModalOpen: (open) => set({ isConnectModalOpen: open }),
  clearMessages: () => set({ error: null, successMessage: null }),
}));
