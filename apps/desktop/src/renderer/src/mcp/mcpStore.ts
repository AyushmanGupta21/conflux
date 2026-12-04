import { create } from "zustand";
import type {
  McpServerConfig,
  McpAuditLog,
  McpToolDefinition,
  McpTransportType,
} from "@conflux/ipc";

export interface RegisterServerParams {
  name: string;
  command: string;
  args?: string[];
  description?: string;
  transport?: McpTransportType;
  env?: Record<string, string>;
  allowedCapabilities?: string[];
  disabledTools?: string[];
  autoStart?: boolean;
}

export interface McpStoreState {
  servers: McpServerConfig[];
  selectedServerId: string | null;
  auditLogs: McpAuditLog[];
  activeTab: "servers" | "tools" | "audit";
  isLoading: boolean;
  error: string | null;
  successMessage: string | null;
  isAddModalOpen: boolean;
  isTestToolModalOpen: boolean;
  selectedToolForTest: { serverId: string; tool: McpToolDefinition } | null;
  toolTestResult: string | null;

  // Actions
  loadServers: (workspaceId?: string) => Promise<void>;
  registerServer: (workspaceId: string, params: RegisterServerParams) => Promise<boolean>;
  unregisterServer: (serverId: string) => Promise<boolean>;
  startServer: (serverId: string) => Promise<boolean>;
  stopServer: (serverId: string) => Promise<boolean>;
  checkHealth: (serverId: string) => Promise<void>;
  revokeServer: (serverId: string, reason?: string) => Promise<boolean>;
  updateToolStatus: (
    serverId: string,
    toolName: string,
    updates: { enabled?: boolean; autoApprove?: boolean },
  ) => Promise<void>;
  loadAuditLogs: (serverId?: string) => Promise<void>;
  invokeTool: (
    serverId: string,
    toolName: string,
    parameters: Record<string, unknown>,
  ) => Promise<boolean>;
  setActiveTab: (tab: "servers" | "tools" | "audit") => void;
  setSelectedServerId: (id: string | null) => void;
  setAddModalOpen: (open: boolean) => void;
  openTestToolModal: (serverId: string, tool: McpToolDefinition) => void;
  closeTestToolModal: () => void;
  clearMessages: () => void;
}

export const useMcpStore = create<McpStoreState>((set, get) => ({
  servers: [],
  selectedServerId: null,
  auditLogs: [],
  activeTab: "servers",
  isLoading: false,
  error: null,
  successMessage: null,
  isAddModalOpen: false,
  isTestToolModalOpen: false,
  selectedToolForTest: null,
  toolTestResult: null,

  loadServers: async (workspaceId) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.mcp.listServers({ workspaceId });
      if (res.ok) {
        set({ servers: res.data.servers, isLoading: false });
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: (err as Error).message, isLoading: false });
    }
  },

  registerServer: async (workspaceId, params) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.mcp.registerServer({
        workspaceId,
        name: params.name,
        command: params.command,
        args: params.args,
        description: params.description,
        transport: params.transport,
        env: params.env,
        allowedCapabilities: params.allowedCapabilities,
        disabledTools: params.disabledTools,
        autoStart: params.autoStart,
      });

      if (res.ok) {
        set((state) => ({
          servers: [...state.servers.filter((s) => s.id !== res.data.server.id), res.data.server],
          isLoading: false,
          isAddModalOpen: false,
          successMessage: `Server '${res.data.server.name}' registered successfully.`,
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

  unregisterServer: async (serverId) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.mcp.unregisterServer({ serverId });
      if (res.ok && res.data.success) {
        set((state) => ({
          servers: state.servers.filter((s) => s.id !== serverId),
          selectedServerId: state.selectedServerId === serverId ? null : state.selectedServerId,
          isLoading: false,
          successMessage: "Server unregistered successfully.",
        }));
        return true;
      } else {
        set({ error: res.ok ? "Failed to unregister" : res.error.message, isLoading: false });
        return false;
      }
    } catch (err) {
      set({ error: (err as Error).message, isLoading: false });
      return false;
    }
  },

  startServer: async (serverId) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.mcp.startServer({ serverId });
      if (res.ok) {
        set((state) => ({
          servers: state.servers.map((s) => (s.id === serverId ? res.data.server : s)),
          isLoading: false,
          successMessage: `Server '${res.data.server.name}' connected. Discovered ${res.data.server.manifest?.tools.length ?? 0} tool(s).`,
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

  stopServer: async (serverId) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.mcp.stopServer({ serverId });
      if (res.ok) {
        set((state) => ({
          servers: state.servers.map((s) => (s.id === serverId ? res.data.server : s)),
          isLoading: false,
          successMessage: `Server '${res.data.server.name}' stopped.`,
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

  checkHealth: async (serverId) => {
    try {
      const res = await window.conflux.mcp.checkHealth({ serverId });
      if (res.ok) {
        set((state) => ({
          servers: state.servers.map((s) =>
            s.id === serverId
              ? {
                  ...s,
                  healthStatus: res.data.healthStatus,
                  status: res.data.status,
                  latencyMs: res.data.latencyMs ?? s.latencyMs,
                  lastPingAt: Date.now(),
                }
              : s,
          ),
        }));
      }
    } catch (err) {
      set({ error: (err as Error).message });
    }
  },

  revokeServer: async (serverId, reason) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.mcp.revokeServer({ serverId, reason });
      if (res.ok && res.data.success) {
        set((state) => ({
          servers: state.servers.map((s) =>
            s.id === serverId
              ? {
                  ...s,
                  status: "revoked",
                  healthStatus: "unhealthy",
                  errorMessage: reason ?? "Server revoked by operator.",
                }
              : s,
          ),
          isLoading: false,
          successMessage: "Server revoked immediately. All tools deactivated.",
        }));
        return true;
      } else {
        set({ error: res.ok ? "Failed to revoke" : res.error.message, isLoading: false });
        return false;
      }
    } catch (err) {
      set({ error: (err as Error).message, isLoading: false });
      return false;
    }
  },

  updateToolStatus: async (serverId, toolName, updates) => {
    try {
      const res = await window.conflux.mcp.updateToolStatus({
        serverId,
        toolName,
        enabled: updates.enabled,
        autoApprove: updates.autoApprove,
      });

      if (res.ok) {
        set((state) => ({
          servers: state.servers.map((s) => {
            if (s.id !== serverId || !s.manifest) return s;
            return {
              ...s,
              manifest: {
                ...s.manifest,
                tools: s.manifest.tools.map((t) => (t.name === toolName ? res.data.tool : t)),
              },
            };
          }),
        }));
      }
    } catch (err) {
      set({ error: (err as Error).message });
    }
  },

  loadAuditLogs: async (serverId) => {
    try {
      const res = await window.conflux.mcp.listAuditLogs({ serverId, limit: 100 });
      if (res.ok) {
        set({ auditLogs: res.data.logs });
      }
    } catch (err) {
      set({ error: (err as Error).message });
    }
  },

  invokeTool: async (serverId, toolName, parameters) => {
    set({ isLoading: true, error: null, toolTestResult: null });
    try {
      const res = await window.conflux.mcp.invokeTool({
        serverId,
        toolName,
        parameters,
        autoApproved: true,
      });

      if (res.ok && res.data.success) {
        set({
          isLoading: false,
          toolTestResult: JSON.stringify(res.data.result, null, 2),
          successMessage: `Tool executed in ${res.data.durationMs}ms`,
        });
        return true;
      } else {
        const msg = res.ok ? res.data.error : res.error.message;
        set({
          isLoading: false,
          error: msg ?? "Execution failed",
          toolTestResult: `Error: ${msg ?? "Execution failed"}`,
        });
        return false;
      }
    } catch (err) {
      const msg = (err as Error).message;
      set({ isLoading: false, error: msg, toolTestResult: `Error: ${msg}` });
      return false;
    }
  },

  setActiveTab: (activeTab) => set({ activeTab }),
  setSelectedServerId: (selectedServerId) => set({ selectedServerId }),
  setAddModalOpen: (isAddModalOpen) => set({ isAddModalOpen }),
  openTestToolModal: (serverId, tool) =>
    set({
      isTestToolModalOpen: true,
      selectedToolForTest: { serverId, tool },
      toolTestResult: null,
    }),
  closeTestToolModal: () =>
    set({ isTestToolModalOpen: false, selectedToolForTest: null, toolTestResult: null }),
  clearMessages: () => set({ error: null, successMessage: null }),
}));
