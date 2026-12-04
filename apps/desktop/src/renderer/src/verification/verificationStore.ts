import { create } from "zustand";
import type {
  VerificationJob,
  VerificationTaskType,
  VerificationEvidence,
} from "@conflux/ipc";

export interface VerificationCacheStats {
  hitCount: number;
  missCount: number;
  totalEntries: number;
  savedMs: number;
}

interface VerificationState {
  workspaceId: string | null;
  latestJob: VerificationJob | null;
  jobs: VerificationJob[];
  graphJobs: VerificationJob[];
  evidenceList: VerificationEvidence[];
  cacheStats: VerificationCacheStats | null;
  isRunning: boolean;
  error: string | null;

  setWorkspace: (workspaceId: string | null) => void;
  loadLatest: () => Promise<void>;
  loadEvidence: () => Promise<void>;
  loadCacheStats: () => Promise<void>;
  runVerification: (taskType: VerificationTaskType, command?: string) => Promise<VerificationJob | null>;
  runPipeline: () => Promise<void>;
  recordHumanReview: (decision: 'approved' | 'rejected', notes: string) => Promise<void>;
  updateJob: (job: VerificationJob) => void;
}

export const useVerificationStore = create<VerificationState>((set, get) => ({
  workspaceId: null,
  latestJob: null,
  jobs: [],
  graphJobs: [],
  evidenceList: [],
  cacheStats: null,
  isRunning: false,
  error: null,

  setWorkspace: (workspaceId) => {
    const prev = get().workspaceId;
    if (prev === workspaceId) return;
    set({
      workspaceId,
      latestJob: null,
      jobs: [],
      graphJobs: [],
      evidenceList: [],
      cacheStats: null,
      isRunning: false,
      error: null,
    });
    if (workspaceId) {
      void get().loadLatest();
      void get().loadEvidence();
      void get().loadCacheStats();
    }
  },

  loadLatest: async () => {
    const { workspaceId } = get();
    if (!workspaceId) return;

    const [latestRes, listRes] = await Promise.all([
      window.conflux.verification.getLatest({ workspaceId }),
      window.conflux.verification.list({ workspaceId }),
    ]);

    if (latestRes.ok) {
      set({ latestJob: latestRes.data.latestJob });
    }
    if (listRes.ok) {
      set({ jobs: listRes.data.jobs });
    }
  },

  loadEvidence: async () => {
    const { workspaceId } = get();
    if (!workspaceId) return;

    const res = await window.conflux.verification.getEvidence({ workspaceId });
    if (res.ok) {
      set({ evidenceList: res.data.evidence });
    }
  },

  loadCacheStats: async () => {
    const { workspaceId } = get();
    if (!workspaceId) return;

    const res = await window.conflux.verification.getCacheStats({ workspaceId });
    if (res.ok) {
      set({ cacheStats: res.data });
    }
  },

  runVerification: async (taskType, command) => {
    const { workspaceId } = get();
    if (!workspaceId) return null;

    set({ isRunning: true, error: null });

    const result = await window.conflux.verification.run({
      workspaceId,
      taskType,
      command,
    });

    if (result.ok) {
      set({
        latestJob: result.data.job,
        isRunning: false,
      });
      void get().loadCacheStats();
      return result.data.job;
    } else {
      set({ isRunning: false, error: result.error.message });
      return null;
    }
  },

  runPipeline: async () => {
    const { workspaceId } = get();
    if (!workspaceId) return;

    set({ isRunning: true, error: null });

    const res = await window.conflux.verification.runGraph({
      workspaceId,
      runParallel: true,
    });

    if (res.ok) {
      set({
        graphJobs: res.data.jobs,
        latestJob: res.data.jobs[res.data.jobs.length - 1] ?? null,
        isRunning: false,
      });
      void get().loadCacheStats();
      void get().loadLatest();
    } else {
      set({ isRunning: false, error: res.error.message });
    }
  },

  recordHumanReview: async (decision, notes) => {
    const { workspaceId } = get();
    if (!workspaceId) return;

    set({ isRunning: true, error: null });

    const res = await window.conflux.verification.recordHumanReview({
      workspaceId,
      reviewerId: "User",
      decision,
      notes,
    });

    if (res.ok) {
      set((state) => ({
        evidenceList: [res.data.evidence, ...state.evidenceList],
        latestJob: res.data.job,
        isRunning: false,
      }));
      void get().loadLatest();
    } else {
      set({ isRunning: false, error: res.error.message });
    }
  },

  updateJob: (job) => {
    set((state) => {
      const idx = state.jobs.findIndex((j) => j.jobId === job.jobId);
      const newJobs = idx >= 0
        ? [...state.jobs.slice(0, idx), job, ...state.jobs.slice(idx + 1)]
        : [job, ...state.jobs];
      return {
        jobs: newJobs,
        latestJob: state.latestJob?.jobId === job.jobId ? job : state.latestJob,
      };
    });
  },
}));
