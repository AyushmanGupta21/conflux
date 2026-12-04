import { create } from "zustand";
import type { IpcResponse } from "@conflux/ipc";
import { useWorkspaceStore } from "../workbench/workspaceStore";
import { settleBuffersBeforeApply } from "../editor/unsavedPaths";
import type { ProjectFilesListing, SnapshotImport, SnapshotProgress } from "./projectFilesModel";

/**
 * Project files from a teammate, for the linked folder (docs/plans/multi-device-agents.md,
 * "Project snapshots"): the teammates' latest shared files, sharing this folder's, and copying a
 * teammate's into it. All I/O goes through the bridge; the main process does the copying.
 */
type Result<T> = { ok: true; data: T } | { ok: false; error: string };

interface ProjectFilesStore {
  projectId: string | null;
  listing: ProjectFilesListing | null;
  loading: boolean;
  error: string | null;
  /** Sharing this folder's files. */
  publishing: boolean;
  /** The snapshot being copied into this folder. */
  importing: string | null;
  progress: SnapshotProgress | null;
  /** The last import from this window (the results dialog), per snapshot. */
  lastImport: SnapshotImport | null;
  /** The results dialog is open on `lastImport` (or the snapshot id to review). */
  dialog: string | null;

  setProject: (projectId: string | null) => void;
  load: () => Promise<void>;
  publish: () => Promise<Result<IpcResponse<"team:publishSnapshot">>>;
  importFrom: (snapshotId: string, confirmExecSensitive?: boolean) => Promise<Result<SnapshotImport>>;
  theirs: (snapshotId: string, path: string) => Promise<Result<IpcResponse<"team:getSnapshotFile">>>;
  takeTheirs: (snapshotId: string, path: string, confirmExecSensitive: boolean) => Promise<Result<IpcResponse<"team:takeTheirs">>>;
  keepMine: (snapshotId: string, path: string) => Promise<Result<IpcResponse<"team:keepMine">>>;
  onProgress: (p: SnapshotProgress) => void;
  openDialog: (snapshotId: string | null) => void;
}

const failed = (error: unknown): { ok: false; error: string } => ({ ok: false, error: error instanceof Error ? error.message : "The CONFLUX server did not answer." });
const notLinked = { ok: false as const, error: "This folder is not linked to a shared project." };

let generation = 0;

/** The linked project and the open folder, or null. */
function target(projectId: string | null): { projectId: string; workspaceId: string } | null {
  const workspaceId = useWorkspaceStore.getState().workspace?.workspaceId;
  return projectId && workspaceId ? { projectId, workspaceId } : null;
}

export const useProjectFiles = create<ProjectFilesStore>((set, get) => ({
  projectId: null,
  listing: null,
  loading: false,
  error: null,
  publishing: false,
  importing: null,
  progress: null,
  lastImport: null,
  dialog: null,

  setProject: (projectId) => {
    if (projectId === get().projectId) return;
    generation += 1;
    set({ projectId, listing: null, loading: false, error: null, publishing: false, importing: null, progress: null, lastImport: null, dialog: null });
    if (projectId) void get().load();
  },

  load: async () => {
    const t = target(get().projectId);
    if (!t) return;
    const mine = ++generation;
    set({ loading: true });
    try {
      const result = await window.conflux.team.listSnapshots(t);
      if (mine !== generation || get().projectId !== t.projectId) return;
      if (result.ok) set({ listing: result.data, loading: false, error: null });
      else set({ loading: false, error: result.error.message });
    } catch (error) {
      if (mine === generation) set({ loading: false, error: failed(error).error });
    }
  },

  publish: async () => {
    const t = target(get().projectId);
    if (!t) return notLinked;
    if (get().publishing) return { ok: false, error: "Already sharing." };
    set({ publishing: true, progress: null });
    try {
      const result = await window.conflux.team.publishSnapshot(t);
      if (!result.ok) return { ok: false, error: result.error.message };
      void get().load();
      return { ok: true, data: result.data };
    } catch (error) {
      return failed(error);
    } finally {
      set({ publishing: false, progress: null });
    }
  },

  importFrom: async (snapshotId, confirmExecSensitive = false) => {
    const t = target(get().projectId);
    if (!t) return notLinked;
    if (get().importing) return { ok: false, error: "Already copying project files." };
    set({ importing: snapshotId, progress: null });
    try {
      // Edits typed just now reach the disk first (or count as unsaved): never written under.
      await settleBuffersBeforeApply();
      const result = await window.conflux.team.importSnapshot({ ...t, snapshotId, ...(confirmExecSensitive ? { confirmExecSensitive: true } : {}) });
      if (!result.ok) return { ok: false, error: result.error.message };
      set({ lastImport: result.data });
      void get().load();
      return { ok: true, data: result.data };
    } catch (error) {
      return failed(error);
    } finally {
      set({ importing: null, progress: null });
    }
  },

  theirs: async (snapshotId, path) => {
    const t = target(get().projectId);
    if (!t) return notLinked;
    try {
      const result = await window.conflux.team.getSnapshotFile({ ...t, snapshotId, path });
      return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error.message };
    } catch (error) {
      return failed(error);
    }
  },

  takeTheirs: async (snapshotId, path, confirmExecSensitive) => {
    const t = target(get().projectId);
    if (!t) return notLinked;
    try {
      const result = await window.conflux.team.takeTheirs({ ...t, changesetId: snapshotId, path, ...(confirmExecSensitive ? { confirmExecSensitive: true } : {}) });
      if (!result.ok) return { ok: false, error: result.error.message };
      settleFile(get, set, path, "applied");
      void get().load();
      return { ok: true, data: result.data };
    } catch (error) {
      return failed(error);
    }
  },

  keepMine: async (snapshotId, path) => {
    const t = target(get().projectId);
    if (!t) return notLinked;
    try {
      const result = await window.conflux.team.keepMine({ ...t, changesetId: snapshotId, path });
      if (!result.ok) return { ok: false, error: result.error.message };
      settleFile(get, set, path, "kept");
      void get().load();
      return { ok: true, data: result.data };
    } catch (error) {
      return failed(error);
    }
  },

  onProgress: (p) => {
    if (p.projectId !== get().projectId || (!get().publishing && !get().importing)) return;
    set({ progress: p });
  },

  openDialog: (snapshotId) => set({ dialog: snapshotId }),
}));

/** A conflict settled from the results dialog: the row says so without another import. */
function settleFile(get: () => ProjectFilesStore, set: (p: Partial<ProjectFilesStore>) => void, path: string, how: "applied" | "kept"): void {
  const last = get().lastImport;
  if (!last) return;
  const files = last.files.map((f) => (f.path === path ? { ...f, outcome: how === "applied" ? ("applied" as const) : ("already" as const), reason: how === "applied" ? "took_theirs" : "kept_mine" } : f));
  set({ lastImport: { ...last, files, summary: { ...last.summary, conflicts: last.summary.conflicts.filter((p) => p !== path) } } });
}
