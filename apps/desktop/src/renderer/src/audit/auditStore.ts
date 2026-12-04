import { create } from "zustand";
import type {
  AuditEvent,
  AuditCategory,
  AuditQueryFilter,
  AuditVerifyChainResult,
} from "@conflux/ipc";

export interface AuditStoreState {
  events: AuditEvent[];
  totalCount: number;
  selectedEvent: AuditEvent | null;
  filter: Partial<AuditQueryFilter>;
  verificationResult: AuditVerifyChainResult | null;
  isVerifying: boolean;
  isLoading: boolean;
  isExporting: boolean;
  error: string | null;
  exportNotification: string | null;

  // Actions
  setFilter: (partial: Partial<AuditQueryFilter>) => void;
  fetchEvents: (workspaceId: string) => Promise<void>;
  selectEvent: (event: AuditEvent | null) => void;
  verifyIntegrity: (workspaceId: string) => Promise<AuditVerifyChainResult | null>;
  exportEvents: (workspaceId: string, format: "json" | "csv") => Promise<{ data: string; filename: string } | null>;
  clearMessages: () => void;
}

export const useAuditStore = create<AuditStoreState>((set, get) => ({
  events: [],
  totalCount: 0,
  selectedEvent: null,
  filter: {
    limit: 50,
    offset: 0,
  },
  verificationResult: null,
  isVerifying: false,
  isLoading: false,
  isExporting: false,
  error: null,
  exportNotification: null,

  setFilter: (partial) => {
    set((state) => ({
      filter: { ...state.filter, ...partial },
    }));
  },

  fetchEvents: async (workspaceId: string) => {
    set({ isLoading: true, error: null });
    try {
      const currentFilter = get().filter;
      const queryFilter: AuditQueryFilter = {
        workspaceId,
        category: currentFilter.category,
        action: currentFilter.action,
        actorType: currentFilter.actorType,
        status: currentFilter.status,
        query: currentFilter.query || undefined,
        fromTimestamp: currentFilter.fromTimestamp,
        toTimestamp: currentFilter.toTimestamp,
        limit: currentFilter.limit ?? 50,
        offset: currentFilter.offset ?? 0,
      };

      const res = await window.conflux.audit.listEvents(queryFilter);
      if (!res.ok) {
        set({ error: res.error.message, isLoading: false });
        return;
      }

      set({
        events: res.data.events,
        totalCount: res.data.totalCount,
        isLoading: false,
      });
    } catch (err) {
      set({ error: (err as Error).message, isLoading: false });
    }
  },

  selectEvent: (event) => {
    set({ selectedEvent: event });
  },

  verifyIntegrity: async (workspaceId: string) => {
    set({ isVerifying: true, error: null });
    try {
      const res = await window.conflux.audit.verifyChain({ workspaceId });
      if (!res.ok) {
        set({ error: res.error.message, isVerifying: false });
        return null;
      }
      set({ verificationResult: res.data, isVerifying: false });
      return res.data;
    } catch (err) {
      set({ error: (err as Error).message, isVerifying: false });
      return null;
    }
  },

  exportEvents: async (workspaceId: string, format: "json" | "csv") => {
    set({ isExporting: true, error: null });
    try {
      const currentFilter = get().filter;
      const res = await window.conflux.audit.exportEvents({
        workspaceId,
        format,
        category: currentFilter.category,
        action: currentFilter.action,
        actorType: currentFilter.actorType,
        status: currentFilter.status,
        query: currentFilter.query || undefined,
        limit: 1000,
        offset: 0,
      });

      if (!res.ok) {
        set({ error: res.error.message, isExporting: false });
        return null;
      }

      // Download file in browser/renderer via blob
      const blob = new Blob([res.data.data], { type: res.data.mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = res.data.filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      set({
        isExporting: false,
        exportNotification: `Successfully exported ${res.data.filename}`,
      });
      return { data: res.data.data, filename: res.data.filename };
    } catch (err) {
      set({ error: (err as Error).message, isExporting: false });
      return null;
    }
  },

  clearMessages: () => {
    set({ error: null, exportNotification: null });
  },
}));
