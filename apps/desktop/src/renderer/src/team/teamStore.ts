import { create } from "zustand";
import type { IpcRequest, IpcResponse, TeamStatus } from "@conflux/ipc";
import { useWorkspaceStore } from "../workbench/workspaceStore";
import { settleBuffersBeforeApply } from "../editor/unsavedPaths";

/**
 * Renderer cache of `team:getStatus` for the shared project linked to this window's folder
 * (docs/plans/multi-device-agents.md, slice 3). All I/O goes through the bridge; the main
 * process holds the session. Presence is not stored here: it is read live from the shared
 * store and merged by `buildTeamModel`.
 */
interface TeamStore {
  projectId: string | null;
  status: TeamStatus | null;
  /** First load for this project in flight. */
  loading: boolean;
  /** A refresh is in flight (initial or background). */
  refreshing: boolean;
  error: string | null;
  updatedAt: number | null;

  /** Work items created from this window, shown even before they have subtasks. */
  localWorkItems: string[];

  /** Point the store at a project (or none); clears data that belongs to another project. */
  setProject: (projectId: string | null) => void;
  refresh: () => Promise<void>;
  /** Slice 6: writes to the shared board and messages to agents. `error` is shown to the person. */
  createWorkItem: (title: string, description: string) => Promise<{ ok: true; taskId: string } | { ok: false; error: string }>;
  addSubtasks: (parentTaskId: string, subtasks: IpcRequest<"team:addSubtasks">["subtasks"]) => Promise<{ ok: true } | { ok: false; error: string }>;
  sendMessage: (text: string, to: { workTaskId?: string; toAgentId?: string }) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Slice 7: a teammate's changeset with its files, and how each stands in this checkout. */
  getChangeset: (changesetId: string) => Promise<{ ok: true; data: IpcResponse<"team:getChangeset"> } | { ok: false; error: string }>;
  /** Slice 7: applies a teammate's changeset to this checkout (files that can run code only when confirmed). */
  applyChanges: (changesetId: string, confirmExecSensitive: boolean) => Promise<{ ok: true; data: IpcResponse<"team:applyChanges"> } | { ok: false; error: string }>;
  /** Slice 7: writes a conflict's saved teammate version over this checkout's file (as the person). */
  takeTheirs: (changesetId: string, path: string, confirmExecSensitive: boolean) => Promise<{ ok: true; data: IpcResponse<"team:takeTheirs"> } | { ok: false; error: string }>;
  /** G5: keeps this checkout's version of a conflicting file (the teammate's kept copy is deleted; nothing is written). */
  keepMine: (changesetId: string, path: string) => Promise<{ ok: true; data: IpcResponse<"team:keepMine"> } | { ok: false; error: string }>;
  /** Phase 5: the work item's changesets as commits on a new local branch (nothing is pushed). */
  exportWorkBranch: (
    workTaskId: string,
    options: { branchName?: string; confirmExecSensitive?: boolean },
  ) => Promise<{ ok: true; data: IpcResponse<"team:exportWorkBranch"> } | { ok: false; error: string }>;
}

const failed = (error: unknown): { ok: false; error: string } => ({ ok: false, error: error instanceof Error ? error.message : "The CONFLUX server did not answer." });

let generation = 0;

export const useTeamStore = create<TeamStore>((set, get) => ({
  projectId: null,
  status: null,
  loading: false,
  refreshing: false,
  error: null,
  updatedAt: null,
  localWorkItems: [],

  setProject: (projectId) => {
    if (projectId === get().projectId) return;
    generation += 1;
    set({ projectId, status: null, loading: projectId !== null, refreshing: false, error: null, updatedAt: null, localWorkItems: [] });
  },

  createWorkItem: async (title, description) => {
    const projectId = get().projectId;
    if (!projectId) return { ok: false, error: "This folder is not linked to a shared project." };
    try {
      const result = await window.conflux.team.createWorkItem({ projectId, title, ...(description.trim() ? { description } : {}) });
      if (!result.ok) return { ok: false, error: result.error.message };
      if (get().projectId === projectId) set({ localWorkItems: [...get().localWorkItems, result.data.task.task_id] });
      void get().refresh();
      return { ok: true, taskId: result.data.task.task_id };
    } catch (error) {
      return failed(error);
    }
  },

  addSubtasks: async (parentTaskId, subtasks) => {
    const projectId = get().projectId;
    if (!projectId) return { ok: false, error: "This folder is not linked to a shared project." };
    try {
      const result = await window.conflux.team.addSubtasks({ projectId, parentTaskId, subtasks });
      if (!result.ok) return { ok: false, error: result.error.message };
      void get().refresh();
      return { ok: true };
    } catch (error) {
      return failed(error);
    }
  },

  sendMessage: async (text, to) => {
    const projectId = get().projectId;
    if (!projectId) return { ok: false, error: "This folder is not linked to a shared project." };
    try {
      const result = await window.conflux.team.sendMessage({ projectId, text, ...to });
      if (!result.ok) return { ok: false, error: result.error.message };
      void get().refresh();
      return { ok: true };
    } catch (error) {
      return failed(error);
    }
  },

  getChangeset: async (changesetId) => {
    const projectId = get().projectId;
    const workspaceId = useWorkspaceStore.getState().workspace?.workspaceId;
    if (!projectId || !workspaceId) return { ok: false, error: "This folder is not linked to a shared project." };
    try {
      const result = await window.conflux.team.getChangeset({ projectId, workspaceId, changesetId });
      return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error.message };
    } catch (error) {
      return failed(error);
    }
  },

  applyChanges: async (changesetId, confirmExecSensitive) => {
    const projectId = get().projectId;
    const workspaceId = useWorkspaceStore.getState().workspace?.workspaceId;
    if (!projectId || !workspaceId) return { ok: false, error: "This folder is not linked to a shared project." };
    try {
      await settleBuffersBeforeApply();
      const result = await window.conflux.team.applyChanges({ projectId, workspaceId, changesetId, ...(confirmExecSensitive ? { confirmExecSensitive: true } : {}) });
      if (!result.ok) return { ok: false, error: result.error.message };
      // The files that just reached this disk get the Explorer's "arrived" chip (the person's own
      // apply already says what happened, so no second toast).
      void import("./teamToasts").then((m) => m.noteArrivals(result.data.files, m.changesetAuthor(changesetId), null), () => undefined);
      void get().refresh();
      return { ok: true, data: result.data };
    } catch (error) {
      return failed(error);
    }
  },

  takeTheirs: async (changesetId, path, confirmExecSensitive) => {
    const projectId = get().projectId;
    const workspaceId = useWorkspaceStore.getState().workspace?.workspaceId;
    if (!projectId || !workspaceId) return { ok: false, error: "This folder is not linked to a shared project." };
    try {
      const result = await window.conflux.team.takeTheirs({ projectId, workspaceId, changesetId, path, ...(confirmExecSensitive ? { confirmExecSensitive: true } : {}) });
      if (!result.ok) return { ok: false, error: result.error.message };
      void get().refresh();
      return { ok: true, data: result.data };
    } catch (error) {
      return failed(error);
    }
  },

  keepMine: async (changesetId, path) => {
    const projectId = get().projectId;
    const workspaceId = useWorkspaceStore.getState().workspace?.workspaceId;
    if (!projectId || !workspaceId) return { ok: false, error: "This folder is not linked to a shared project." };
    try {
      const result = await window.conflux.team.keepMine({ projectId, workspaceId, changesetId, path });
      if (!result.ok) return { ok: false, error: result.error.message };
      void get().refresh();
      return { ok: true, data: result.data };
    } catch (error) {
      return failed(error);
    }
  },

  exportWorkBranch: async (workTaskId, options) => {
    const projectId = get().projectId;
    const workspaceId = useWorkspaceStore.getState().workspace?.workspaceId;
    if (!projectId || !workspaceId) return { ok: false, error: "This folder is not linked to a shared project." };
    try {
      const branchName = options.branchName?.trim();
      const result = await window.conflux.team.exportWorkBranch({
        projectId,
        workspaceId,
        workTaskId,
        ...(branchName ? { branchName } : {}),
        ...(options.confirmExecSensitive ? { confirmExecSensitive: true } : {}),
      });
      return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error.message };
    } catch (error) {
      return failed(error);
    }
  },

  refresh: () => {
    const projectId = get().projectId;
    if (!projectId) return Promise.resolve();
    // Single flight: while a fetch for this project is going, later calls (events, the poll,
    // after a write) share one follow-up fetch instead of each starting another. Each fetch is
    // about ten server requests; stacking them on a slow server starved its connections for
    // agents (live two-device test, 2026-11-30).
    if (flight && flight.projectId === projectId) {
      const current = flight;
      current.again ??= current.done.then(() => get().refresh());
      return current.again;
    }
    const current: Flight = { projectId, done: Promise.resolve(), again: null };
    current.done = load(projectId).finally(() => {
      if (flight === current) flight = null;
    });
    flight = current;
    return current.done;
  },
}));

interface Flight {
  projectId: string;
  done: Promise<void>;
  /** The one follow-up fetch asked for while `done` was going. */
  again: Promise<void> | null;
}

let flight: Flight | null = null;

/** One `team:getStatus` for `projectId` into the store. */
async function load(projectId: string): Promise<void> {
  const { getState: get, setState: set } = useTeamStore;
  const mine = ++generation;
  set({ refreshing: true, ...(get().status ? {} : { loading: true }) });
  let result: Awaited<ReturnType<typeof window.conflux.team.getStatus>>;
  try {
    result = await window.conflux.team.getStatus({ projectId });
  } catch (error) {
    result = { ok: false, error: { code: "INTERNAL_ERROR", message: error instanceof Error ? error.message : "The team could not be loaded." } };
  }
  // A newer refresh, or a different project, owns the store now.
  if (mine !== generation || get().projectId !== projectId) return;
  if (result.ok) {
    set({ status: result.data.status, loading: false, refreshing: false, error: null, updatedAt: Date.now() });
  } else {
    // Keep the last known picture; the view shows the error next to it.
    set({ loading: false, refreshing: false, error: result.error.message });
  }
}
