import { create } from "zustand";
import type { TelemetryMetricsSummary, TelemetryTrace } from "@conflux/ipc";

export interface TelemetryFilter {
  minDurationMs?: number | undefined;
  hasErrors?: boolean | undefined;
  query?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export interface TelemetryStoreState {
  traces: TelemetryTrace[];
  totalCount: number;
  selectedTrace: TelemetryTrace | null;
  metrics: TelemetryMetricsSummary | null;
  filter: TelemetryFilter;
  isLoading: boolean;
  isExporting: boolean;
  error: string | null;
  exportNotification: string | null;

  // Actions
  fetchTraces: () => Promise<void>;
  fetchMetrics: () => Promise<void>;
  selectTrace: (traceId: string | null) => Promise<void>;
  setFilter: (partial: Partial<TelemetryFilter>) => void;
  exportTraces: (format: "json" | "otlp", traceId?: string) => Promise<boolean>;
  clearMessages: () => void;
}

export const useTelemetryStore = create<TelemetryStoreState>((set, get) => ({
  traces: [],
  totalCount: 0,
  selectedTrace: null,
  metrics: null,
  filter: {
    limit: 50,
    offset: 0,
  },
  isLoading: false,
  isExporting: false,
  error: null,
  exportNotification: null,

  fetchTraces: async () => {
    set({ isLoading: true, error: null });
    try {
      const currentFilter = get().filter;
      const res = await window.conflux.telemetry.listTraces(currentFilter);
      if (!res.ok) {
        set({ error: res.error.message, isLoading: false });
        return;
      }
      set({
        traces: res.data.traces,
        totalCount: res.data.totalCount,
        isLoading: false,
      });
    } catch (err) {
      set({ error: (err as Error).message, isLoading: false });
    }
  },

  fetchMetrics: async () => {
    try {
      const res = await window.conflux.telemetry.getMetricsSummary({});
      if (res.ok) {
        set({ metrics: res.data.metrics });
      }
    } catch {
      // Ignore
    }
  },

  selectTrace: async (traceId: string | null) => {
    if (!traceId) {
      set({ selectedTrace: null });
      return;
    }
    try {
      const res = await window.conflux.telemetry.getTrace({ traceId });
      if (res.ok && res.data.trace) {
        set({ selectedTrace: res.data.trace });
      }
    } catch {
      // Fallback: check local traces
      const found = get().traces.find((t) => t.traceId === traceId) ?? null;
      set({ selectedTrace: found });
    }
  },

  setFilter: (partial) => {
    set((state) => ({
      filter: { ...state.filter, ...partial },
    }));
  },

  exportTraces: async (format: "json" | "otlp", traceId?: string) => {
    set({ isExporting: true, error: null });
    try {
      const res = await window.conflux.telemetry.exportTraces({ format, traceId });
      if (!res.ok) {
        set({ error: res.error.message, isExporting: false });
        return false;
      }

      // Download file in renderer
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
        exportNotification: `Exported ${res.data.filename}`,
      });
      return true;
    } catch (err) {
      set({ error: (err as Error).message, isExporting: false });
      return false;
    }
  },

  clearMessages: () => {
    set({ error: null, exportNotification: null });
  },
}));
