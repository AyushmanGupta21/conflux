import { create } from "zustand";
import type { EditorCursor, EditorSelection } from "@conflux/ipc";
import { normalizePath, sharedBuffers } from "./sharedBuffers";
import { useCollabStatus } from "./collabStatus";
import { useFollowStore } from "../shared/followStore";
import { changedLines, useExternalReloads } from "./externalReloads";

// Dynamically imported rather than statically — this store is used the
// moment a workspace opens (to open/track files), but Monaco itself
// (~4MB+ of editor code) should only load once something actually renders
// it. A static import here would pull Monaco into every app launch's
// initial bundle, even for a window that never opens a workspace.
const monacoModels = () => import("./monacoModels");

const MAX_RECENT_FILES = 20;

/** Who opened a file: the person (the default), following someone, or the session restore. */
export type OpenSource = "user" | "follow" | "restore";

/** The person picked a file themselves: stop following anyone (website demo: opening a file turns Follow off). */
function takeTheWheel(): void {
  const follow = useFollowStore.getState();
  if (follow.following || follow.followingAgent || follow.watchingLocal) follow.stop();
}

export interface EditorTabState {
  relativePath: string;
  pinned: boolean;
  content: string;
  isDirty: boolean;
  /** The disk mtime this buffer is known to match — the optimistic-concurrency baseline for save. */
  modifiedAt: number | null;
  /** Set when an external change lands while this tab has unsaved edits — surfaced as a banner, never auto-applied. */
  hasExternalConflict: boolean;
  loadState: "loading" | "ready" | "error";
  errorMessage?: string;
}

interface EditorState {
  workspaceId: string | null;
  /** True once the workspace's persisted tabs have been restored; state is only saved after that. */
  hydrated: boolean;
  tabs: EditorTabState[];
  activeRelativePath: string | null;
  activeCursor: EditorCursor | null;
  activeSelection: EditorSelection | null;
  recentlyClosed: string[];
  /** Most-recently-opened files first, deduplicated, capped — persisted across restarts. */
  recentFiles: string[];

  setWorkspace: (workspaceId: string | null) => void;
  /** Binds the store to a workspace and restores its persisted tabs. Idempotent per workspace. */
  hydrate: (workspaceId: string) => Promise<void>;
  /**
   * Opens (or shows) a file. A person opening a file takes the wheel: following stops, so the
   * editor does not bounce back to the followed agent's or teammate's file. Opens done by
   * following pass `{ source: "follow" }`; restoring the last session passes `"restore"`.
   */
  openFile: (relativePath: string, options?: { source?: OpenSource }) => Promise<void>;
  closeTab: (relativePath: string) => void;
  reopenLastClosed: () => void;
  setActiveTab: (relativePath: string) => void;
  togglePinned: (relativePath: string) => void;
  reorderTabs: (fromIndex: number, toIndex: number) => void;
  updateContent: (relativePath: string, content: string) => void;
  updateCursor: (cursor: EditorCursor | null, selection: EditorSelection | null) => void;
  save: (relativePath: string) => Promise<void>;
  reloadFromDisk: (relativePath: string) => Promise<void>;
  /** Hides the "changed on disk" bar and keeps the buffer as it is (nothing is written). */
  dismissExternalConflict: (relativePath: string) => void;
  /**
   * A shared buffer whose text drifted from the file on disk: replaces the shared document
   * with the disk text for everyone (`collab:useDiskVersion`, as this person). The buffer
   * follows through the shared update and settles clean.
   */
  replaceSharedWithDisk: (relativePath: string) => Promise<{ ok: boolean; message: string }>;
  handleExternalFileEvent: (relativePath: string, kind: "created" | "modified" | "deleted") => void;
  /**
   * The explorer renamed or moved `from` (a file or a folder) to `to`: open tabs at or under it
   * follow, keeping their text and unsaved edits.
   */
  renameOpenPaths: (from: string, to: string) => void;
  /**
   * The explorer deleted `path`: tabs at or under it close without asking (the explorer's
   * confirmation already named any unsaved edits; see `dirtyTabsUnder`).
   */
  closeDeletedPaths: (path: string) => void;
  restoreState: (state: {
    openTabs: { relativePath: string; pinned: boolean }[];
    activeRelativePath: string | null;
    activeCursor: EditorCursor | null;
    activeSelection: EditorSelection | null;
    recentRelativePaths?: string[];
  }) => Promise<void>;
}

function findTab(tabs: EditorTabState[], relativePath: string): EditorTabState | undefined {
  return tabs.find((tab) => tab.relativePath === relativePath);
}

function atOrUnder(path: string, base: string): boolean {
  return path === base || path.startsWith(`${base}/`);
}

/** Open tabs at or under `path` that have unsaved edits (the explorer warns before a delete). */
export function dirtyTabsUnder(tabs: EditorTabState[], path: string): EditorTabState[] {
  return tabs.filter((tab) => tab.isDirty && atOrUnder(tab.relativePath, path));
}

/**
 * Paths this window just created, renamed or deleted through the explorer, until when. The
 * file watcher reports the same change a moment later: it must not flag a renamed tab as
 * "changed on disk" or a closed one as deleted, so its events for these paths are skipped.
 */
const localChanges = new Map<string, number>();
const LOCAL_CHANGE_MS = 3_000;

export function expectLocalFileChange(paths: string[], now = Date.now()): void {
  for (const path of paths) localChanges.set(path, now + LOCAL_CHANGE_MS);
}

export function isExpectedLocalChange(path: string, now = Date.now()): boolean {
  for (const [base, until] of localChanges) {
    if (until < now) localChanges.delete(base);
    else if (atOrUnder(path, base)) return true;
  }
  return false;
}

/** How long a shared tab waits for its shared document to catch up with a change on disk. */
const SHARED_SETTLE_MS = 1_500;
const SHARED_SETTLE_STEP_MS = 100;

/**
 * Reads after a change on disk are retried a few times: a file replaced atomically (written to
 * a temporary file, then renamed over it, as an applied changeset is) can be briefly
 * unreadable on Windows, and its "deleted" event comes before the "created" one.
 */
const DISK_READ_ATTEMPTS = 4;
const DISK_READ_RETRY_MS = 120;

type DiskRead = Awaited<ReturnType<Window["conflux"]["workspace"]["readFile"]>>;

async function readDisk(workspaceId: string, relativePath: string): Promise<DiskRead> {
  let result = await window.conflux.workspace.readFile({ workspaceId, relativePath });
  for (let attempt = 1; !result.ok && attempt < DISK_READ_ATTEMPTS; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, DISK_READ_RETRY_MS));
    result = await window.conflux.workspace.readFile({ workspaceId, relativePath });
  }
  return result;
}

/**
 * A tab with no unsaved edits whose file changed on disk shows the new text, as in VS Code (no
 * "changed on disk" bar). Unsaved edits are never replaced: if the person typed while the file
 * was being read, the tab is flagged instead. The changed lines are remembered for the
 * changed-line glow (externalReloads.ts).
 */
async function reloadCleanTab(
  relativePath: string,
  get: () => EditorState,
  set: (fn: (state: EditorState) => Partial<EditorState>) => void,
): Promise<void> {
  const { workspaceId } = get();
  if (!workspaceId) return;
  const result = await readDisk(workspaceId, relativePath);
  if (get().workspaceId !== workspaceId) return;
  const tab = findTab(get().tabs, relativePath);
  if (!tab) return;
  if (!result.ok) {
    // Still unreadable (gone, or locked by another program): say so instead of guessing.
    set((state) => ({ tabs: state.tabs.map((t) => (t.relativePath === relativePath ? { ...t, hasExternalConflict: true } : t)) }));
    return;
  }
  if (tab.isDirty) {
    set((state) => ({ tabs: state.tabs.map((t) => (t.relativePath === relativePath ? { ...t, hasExternalConflict: true } : t)) }));
    return;
  }
  const before = tab.content;
  const after = result.data.content;
  set((state) => ({
    tabs: state.tabs.map((t) =>
      t.relativePath === relativePath
        ? { ...t, content: after, modifiedAt: result.data.modifiedAt, isDirty: false, hasExternalConflict: false, loadState: "ready" }
        : t,
    ),
  }));
  void monacoModels().then((m) => m.syncModelContentIfLoaded(relativePath, after));
  if (before !== after && tab.loadState === "ready") useExternalReloads.getState().record(relativePath, changedLines(before, after));
}

/**
 * A "deleted" event for an open file. An atomic replace (temporary file renamed over it) also
 * reports one, just before the file is back: only a file that is really gone is flagged.
 */
async function confirmDeleted(
  relativePath: string,
  get: () => EditorState,
  set: (fn: (state: EditorState) => Partial<EditorState>) => void,
): Promise<void> {
  const { workspaceId } = get();
  if (!workspaceId) return;
  const result = await readDisk(workspaceId, relativePath);
  if (get().workspaceId !== workspaceId || !findTab(get().tabs, relativePath)) return;
  if (result.ok) {
    get().handleExternalFileEvent(relativePath, "modified");
    return;
  }
  set((state) => ({ tabs: state.tabs.map((t) => (t.relativePath === relativePath ? { ...t, hasExternalConflict: true } : t)) }));
}

/**
 * A file changed on disk while its tab is bound to a shared document. The shared text is the
 * buffer, and the change is often this device's own agent, whose write reaches the buffer
 * through the shared document a moment later (docs/plans/multi-device-agents.md, slice 5).
 * So the buffer is not reloaded over: once it matches the disk the tab is simply clean again.
 * Only if it still differs after a short wait does the usual rule apply (reload a clean tab,
 * flag a dirty one).
 */
async function reconcileSharedTab(
  relativePath: string,
  get: () => EditorState,
  set: (fn: (state: EditorState) => Partial<EditorState>) => void,
): Promise<void> {
  const { workspaceId } = get();
  if (!workspaceId) return;
  const result = await readDisk(workspaceId, relativePath);
  if (!result.ok) return;
  const disk = result.data;
  // Line endings do not make a difference: a teammate's changeset applied to this checkout keeps
  // the file's own style (slice 7) while the shared buffer has the teammate's live edit.
  const sameText = (a: string, b: string): boolean => a === b || a.replace(/\r\n/g, "\n") === b.replace(/\r\n/g, "\n");
  const settled = (): boolean => {
    const tab = findTab(get().tabs, relativePath);
    if (!tab || !sameText(tab.content, disk.content)) return false;
    set((state) => ({
      tabs: state.tabs.map((t) => (t.relativePath === relativePath ? { ...t, isDirty: false, modifiedAt: disk.modifiedAt, hasExternalConflict: false } : t)),
    }));
    return true;
  };
  for (let waited = 0; ; waited += SHARED_SETTLE_STEP_MS) {
    if (settled()) return;
    if (waited >= SHARED_SETTLE_MS) break;
    await new Promise((resolve) => setTimeout(resolve, SHARED_SETTLE_STEP_MS));
  }
  const tab = findTab(get().tabs, relativePath);
  if (!tab) return;
  if (tab.isDirty) {
    set((state) => ({ tabs: state.tabs.map((t) => (t.relativePath === relativePath ? { ...t, hasExternalConflict: true } : t)) }));
  } else {
    void get().reloadFromDisk(relativePath);
  }
}

export const useEditorStore = create<EditorState>((set, get) => ({
  workspaceId: null,
  hydrated: false,
  tabs: [],
  activeRelativePath: null,
  activeCursor: null,
  activeSelection: null,
  recentlyClosed: [],
  recentFiles: [],

  setWorkspace: (workspaceId) => {
    // Only a previous workspace can have models. (On the first bind, the editor chunk may still
    // be loading: a deferred dispose would then destroy the models of the tabs being restored.)
    if (get().workspaceId !== null || get().tabs.length > 0) void monacoModels().then((m) => m.disposeAllModels());
    set({
      workspaceId,
      hydrated: false,
      tabs: [],
      activeRelativePath: null,
      activeCursor: null,
      activeSelection: null,
      recentlyClosed: [],
      recentFiles: [],
    });
  },

  hydrate: async (workspaceId) => {
    if (get().workspaceId === workspaceId) return;
    get().setWorkspace(workspaceId);
    const result = await window.conflux.editor.getState({ workspaceId });
    if (get().workspaceId !== workspaceId) return;
    if (result.ok && result.data.state) {
      await get().restoreState(result.data.state);
    }
    if (get().workspaceId === workspaceId) set({ hydrated: true });
  },

  openFile: async (relativePath, options) => {
    const { workspaceId, tabs } = get();
    if (!workspaceId) return;
    if ((options?.source ?? "user") === "user") takeTheWheel();

    set((state) => ({
      recentFiles: [relativePath, ...state.recentFiles.filter((p) => p !== relativePath)].slice(
        0,
        MAX_RECENT_FILES,
      ),
    }));

    if (findTab(tabs, relativePath)) {
      set({ activeRelativePath: relativePath });
      return;
    }

    const loadingTab: EditorTabState = {
      relativePath,
      pinned: false,
      content: "",
      isDirty: false,
      modifiedAt: null,
      hasExternalConflict: false,
      loadState: "loading",
    };
    set((state) => ({ tabs: [...state.tabs, loadingTab], activeRelativePath: relativePath }));

    const result = await window.conflux.workspace.readFile({ workspaceId, relativePath });

    if (!result.ok) {
      set((state) => ({
        tabs: state.tabs.map((tab) =>
          tab.relativePath === relativePath ? { ...tab, loadState: "error", errorMessage: result.error.message } : tab,
        ),
      }));
      return;
    }

    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.relativePath === relativePath
          ? { ...tab, content: result.data.content, modifiedAt: result.data.modifiedAt, loadState: "ready" }
          : tab,
      ),
    }));
  },

  closeTab: (relativePath) => {
    const tab = findTab(get().tabs, relativePath);
    if (tab?.isDirty) {
      const shouldClose = window.confirm(`"${relativePath}" has unsaved changes. Close anyway?`);
      if (!shouldClose) return;
    }

    void monacoModels().then((m) => m.disposeModel(relativePath));

    set((state) => {
      const remainingTabs = state.tabs.filter((t) => t.relativePath !== relativePath);
      const wasActive = state.activeRelativePath === relativePath;
      return {
        tabs: remainingTabs,
        activeRelativePath: wasActive ? (remainingTabs[remainingTabs.length - 1]?.relativePath ?? null) : state.activeRelativePath,
        recentlyClosed: [relativePath, ...state.recentlyClosed].slice(0, 20),
      };
    });
  },

  reopenLastClosed: () => {
    const [lastClosed, ...rest] = get().recentlyClosed;
    if (!lastClosed) return;
    set({ recentlyClosed: rest });
    void get().openFile(lastClosed);
  },

  setActiveTab: (relativePath) => {
    // Clicking a tab is the person choosing a file: following stops.
    if (relativePath !== get().activeRelativePath) takeTheWheel();
    set({ activeRelativePath: relativePath });
  },

  togglePinned: (relativePath) => {
    set((state) => ({
      tabs: state.tabs.map((tab) => (tab.relativePath === relativePath ? { ...tab, pinned: !tab.pinned } : tab)),
    }));
  },

  reorderTabs: (fromIndex, toIndex) => {
    set((state) => {
      const tabs = [...state.tabs];
      const [moved] = tabs.splice(fromIndex, 1);
      if (!moved) return {};
      tabs.splice(toIndex, 0, moved);
      return { tabs };
    });
  },

  updateContent: (relativePath, content) => {
    set((state) => ({
      // Monaco also reports programmatic updates (a reload from disk applying the same text);
      // only an actual change to the buffer makes the tab dirty.
      tabs: state.tabs.map((tab) =>
        tab.relativePath === relativePath ? { ...tab, content, isDirty: tab.isDirty || content !== tab.content } : tab,
      ),
    }));
  },

  updateCursor: (cursor, selection) => set({ activeCursor: cursor, activeSelection: selection }),

  save: async (relativePath) => {
    const { workspaceId, tabs } = get();
    const tab = findTab(tabs, relativePath);
    if (!workspaceId || !tab) return;

    const result = await window.conflux.workspace.writeFile({
      workspaceId,
      relativePath,
      content: tab.content,
      expectedModifiedAt: tab.modifiedAt,
    });

    if (!result.ok) {
      if (result.error.code === "CONFLICT") {
        set((state) => ({
          tabs: state.tabs.map((t) => (t.relativePath === relativePath ? { ...t, hasExternalConflict: true } : t)),
        }));
      }
      return;
    }

    set((state) => ({
      tabs: state.tabs.map((t) =>
        t.relativePath === relativePath ? { ...t, isDirty: false, modifiedAt: result.data.modifiedAt, hasExternalConflict: false } : t,
      ),
    }));
  },

  reloadFromDisk: async (relativePath) => {
    const { workspaceId } = get();
    if (!workspaceId) return;

    const result = await window.conflux.workspace.readFile({ workspaceId, relativePath });
    if (!result.ok) return;

    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.relativePath === relativePath
          ? {
              ...tab,
              content: result.data.content,
              modifiedAt: result.data.modifiedAt,
              isDirty: false,
              hasExternalConflict: false,
              loadState: "ready",
            }
          : tab,
      ),
    }));
    void monacoModels().then((m) => m.syncModelContentIfLoaded(relativePath, result.data.content));
  },

  replaceSharedWithDisk: async (relativePath) => {
    const { workspaceId } = get();
    const status = useCollabStatus.getState().byPath[normalizePath(relativePath)];
    if (!workspaceId || !status) return { ok: false, message: "This file is not shared right now." };
    if (!status.canEdit) return { ok: false, message: "You can only view this shared file." };
    const result = await window.conflux.collab.useDiskVersion({ documentId: status.documentId, workspaceId });
    if (!result.ok) return { ok: false, message: result.error.message };
    await reconcileSharedTab(relativePath, get, set);
    return {
      ok: true,
      message: result.data.replaced ? "Everyone now has the file as it is on disk." : "The shared version already matched the file on disk.",
    };
  },

  dismissExternalConflict: (relativePath) => {
    set((state) => ({ tabs: state.tabs.map((t) => (t.relativePath === relativePath ? { ...t, hasExternalConflict: false } : t)) }));
  },

  handleExternalFileEvent: (relativePath, kind) => {
    const tab = findTab(get().tabs, relativePath);
    if (!tab) return;
    // The explorer's own create / rename / delete: the tabs already followed it.
    if (kind !== "modified" && isExpectedLocalChange(relativePath)) return;

    if (kind === "deleted") {
      void confirmDeleted(relativePath, get, set);
      return;
    }

    if (sharedBuffers.has(normalizePath(relativePath))) {
      void reconcileSharedTab(relativePath, get, set);
      return;
    }

    if (tab.isDirty) {
      // Never silently clobber unsaved edits — surface it instead (TASK-EDITOR-005).
      set((state) => ({
        tabs: state.tabs.map((t) => (t.relativePath === relativePath ? { ...t, hasExternalConflict: true } : t)),
      }));
    } else {
      // No unsaved edits: just show the new text (VS Code's behaviour for a clean tab).
      void reloadCleanTab(relativePath, get, set);
    }
  },

  renameOpenPaths: (from, to) => {
    const move = (path: string): string => (atOrUnder(path, from) ? `${to}${path.slice(from.length)}` : path);
    const moved = get().tabs.filter((tab) => atOrUnder(tab.relativePath, from));
    if (moved.length === 0) {
      set((state) => ({ recentFiles: state.recentFiles.map(move) }));
      return;
    }
    // Models are keyed by path: the editor makes a new one from the tab's text (unsaved edits included).
    void monacoModels().then((m) => {
      for (const tab of moved) m.disposeModel(tab.relativePath);
    });
    set((state) => ({
      tabs: state.tabs.map((tab) => (atOrUnder(tab.relativePath, from) ? { ...tab, relativePath: move(tab.relativePath) } : tab)),
      activeRelativePath: state.activeRelativePath ? move(state.activeRelativePath) : state.activeRelativePath,
      recentFiles: state.recentFiles.map(move),
      recentlyClosed: state.recentlyClosed.map(move),
    }));
  },

  closeDeletedPaths: (path) => {
    const closing = get().tabs.filter((tab) => atOrUnder(tab.relativePath, path));
    if (closing.length > 0) {
      void monacoModels().then((m) => {
        for (const tab of closing) m.disposeModel(tab.relativePath);
      });
    }
    set((state) => {
      const remaining = state.tabs.filter((tab) => !atOrUnder(tab.relativePath, path));
      const activeGone = state.activeRelativePath !== null && atOrUnder(state.activeRelativePath, path);
      return {
        tabs: remaining,
        activeRelativePath: activeGone ? (remaining[remaining.length - 1]?.relativePath ?? null) : state.activeRelativePath,
        recentFiles: state.recentFiles.filter((p) => !atOrUnder(p, path)),
        recentlyClosed: state.recentlyClosed.filter((p) => !atOrUnder(p, path)),
      };
    });
  },

  restoreState: async (persisted) => {
    const { workspaceId } = get();
    if (!workspaceId) return;
    // A file the user opened while the restore was in flight stays the active one.
    const openedMeanwhile = get().activeRelativePath;

    for (const tab of persisted.openTabs) {
      await get().openFile(tab.relativePath, { source: "restore" });
      if (tab.pinned && !findTab(get().tabs, tab.relativePath)?.pinned) get().togglePinned(tab.relativePath);
    }

    if (openedMeanwhile) {
      set({ activeRelativePath: openedMeanwhile });
      return;
    }
    set({
      activeRelativePath: persisted.activeRelativePath,
      activeCursor: persisted.activeCursor,
      activeSelection: persisted.activeSelection,
      recentFiles: persisted.recentRelativePaths ?? [],
    });
  },
}));
