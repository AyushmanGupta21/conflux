import { create } from "zustand";
import type { BenchmarkReport, BenchmarkId } from "@conflux/ipc";

interface PerformanceState {
  isRunning: boolean;
  activeBenchmarkId: BenchmarkId | null;
  latestReport: BenchmarkReport | null;
  error: string | null;

  runBenchmarks: (quickMode?: boolean) => Promise<void>;
  fetchLatestReport: () => Promise<void>;
  clearError: () => void;
}

export const usePerformanceStore = create<PerformanceState>((set) => ({
  isRunning: false,
  activeBenchmarkId: null,
  latestReport: null,
  error: null,

  runBenchmarks: async (quickMode = false) => {
    set({ isRunning: true, error: null });
    try {
      const res = await window.conflux.performance.runBenchmarks({ quickMode });
      if (!res.ok) {
        set({ isRunning: false, error: res.error.message });
        return;
      }
      set({ latestReport: res.data.report, isRunning: false, activeBenchmarkId: null });
    } catch (err) {
      set({ isRunning: false, error: err instanceof Error ? err.message : String(err) });
    }
  },

  fetchLatestReport: async () => {
    try {
      const res = await window.conflux.performance.getLatestReport();
      if (res.ok && res.data.report) {
        set({ latestReport: res.data.report });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  clearError: () => set({ error: null }),
}));
