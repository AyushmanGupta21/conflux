import { create } from "zustand";

/**
 * Active workspace + explorer tree state.
 *
 * Replaces the directory-navigation state that used to live inside the old
 * WorkspacePanel component. The explorer is a real tree: directories expand in
 * place and children are fetched lazily through `workspace:listDirectoryLazy`.
 */
export interface WorkspaceSummary {
  workspaceId: string;
  projectId: string;
  localPath: string;
  workspaceName: string;
  gitRoot: string | null;
  lastOpenedAt: number;
}

export interface DirEntry {
  name: string;
  isDirectory: boolean;
  isFile: boolean;
  isSymlink: boolean;
}

export interface DirNode {
  status: "loading" | "ready" | "error";
  entries: DirEntry[];
  totalCount: number;
  hasMore: boolean;
  error?: string;
}

/** One visible row in the flattened tree. */
export interface TreeRow {
  path: string;
  name: string;
  depth: number;
  isDirectory: boolean;
  isSymlink: boolean;
  expanded: boolean;
  loading: boolean;
}

interface WorkspaceState {
  loadState: "loading" | "ready";
  workspace: WorkspaceSummary | null;
  /** Directory listings keyed by relative path ("" = root). */
  nodes: Record<string, DirNode>;
  expanded: Record<string, boolean>;
  selectedPath: string | null;

  restore: () => Promise<void>;
  openFolder: (path?: string) => Promise<boolean>;
  /** Switches to a workspace the main process already opened (e.g. after a clone). */
  adoptWorkspace: (workspace: WorkspaceSummary) => Promise<void>;
  loadDirectory: (relativePath: string) => Promise<void>;
  toggleDirectory: (relativePath: string) => void;
  expandDirectory: (relativePath: string) => void;
  collapseDirectory: (relativePath: string) => void;
  collapseAll: () => void;
  refresh: () => Promise<void>;
  select: (relativePath: string | null) => void;
  handleFileChanged: (event: { relativePath: string; kind: "created" | "modified" | "deleted"; isDirectory: boolean }) => void;
  /** After the explorer renamed `from` to `to`: expansion, listings and selection follow, both folders reload. */
  applyRename: (from: string, to: string) => Promise<void>;
  /** After the explorer deleted `path`: its subtree state is dropped and its folder reloads. */
  applyDelete: (path: string) => Promise<void>;
  /** Reloads the listings of `paths` the tree holds (a create or a move into them). */
  reloadFolders: (paths: string[]) => Promise<void>;
}

const PAGE_LIMIT = 2000;

export function parentOf(relativePath: string): string {
  const segments = relativePath.split(/[\\/]/).filter(Boolean);
  segments.pop();
  return segments.join("/");
}

export function joinPath(base: string, name: string): string {
  return base ? `${base}/${name}` : name;
}

function sortEntries(entries: DirEntry[]): DirEntry[] {
  return [...entries].sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
  });
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  loadState: "loading",
  workspace: null,
  nodes: {},
  expanded: {},
  selectedPath: null,

  restore: async () => {
    const result = await window.conflux.workspace.getActive();
    set({ loadState: "ready" });
    if (result.ok && result.data.workspace) {
      set({ workspace: result.data.workspace, nodes: {}, expanded: {}, selectedPath: null });
      await get().loadDirectory("");
    }
  },

  openFolder: async (path) => {
    const result = await window.conflux.workspace.openFolder(path ? { path } : undefined);
    if (!result.ok || !result.data.workspace) return false;
    await get().adoptWorkspace(result.data.workspace);
    return true;
  },

  adoptWorkspace: async (workspace) => {
    set({ workspace, nodes: {}, expanded: {}, selectedPath: null });
    await get().loadDirectory("");
  },

  loadDirectory: async (relativePath) => {
    const workspace = get().workspace;
    if (!workspace) return;
    const existing = get().nodes[relativePath];
    set({
      nodes: {
        ...get().nodes,
        [relativePath]: existing
          ? { ...existing, status: "loading" }
          : { status: "loading", entries: [], totalCount: 0, hasMore: false },
      },
    });
    const result = await window.conflux.workspace.listDirectoryLazy({
      workspaceId: workspace.workspaceId,
      relativePath,
      limit: PAGE_LIMIT,
      offset: 0,
    });
    // Workspace may have changed while awaiting.
    if (get().workspace?.workspaceId !== workspace.workspaceId) return;
    if (!result.ok) {
      set({
        nodes: {
          ...get().nodes,
          [relativePath]: { status: "error", entries: [], totalCount: 0, hasMore: false, error: result.error.message },
        },
      });
      return;
    }
    set({
      nodes: {
        ...get().nodes,
        [relativePath]: {
          status: "ready",
          entries: sortEntries(result.data.entries),
          totalCount: result.data.totalCount,
          hasMore: result.data.hasMore,
        },
      },
    });
  },

  toggleDirectory: (relativePath) => {
    if (get().expanded[relativePath]) get().collapseDirectory(relativePath);
    else get().expandDirectory(relativePath);
  },

  expandDirectory: (relativePath) => {
    set({ expanded: { ...get().expanded, [relativePath]: true } });
    if (!get().nodes[relativePath]) void get().loadDirectory(relativePath);
  },

  collapseDirectory: (relativePath) => {
    const expanded = { ...get().expanded };
    delete expanded[relativePath];
    set({ expanded });
  },

  collapseAll: () => set({ expanded: {} }),

  refresh: async () => {
    const { nodes, expanded } = get();
    const paths = Object.keys(nodes).filter((p) => p === "" || expanded[p]);
    await Promise.all(paths.map((p) => get().loadDirectory(p)));
  },

  select: (relativePath) => set({ selectedPath: relativePath }),

  handleFileChanged: (event) => {
    const normalized = event.relativePath.replace(/\\/g, "/");
    const parent = parentOf(normalized);
    const { nodes, expanded } = get();

    // A watched directory was deleted: drop its subtree state.
    if (event.isDirectory && event.kind === "deleted") {
      const nextNodes = { ...nodes };
      const nextExpanded = { ...expanded };
      for (const key of Object.keys(nextNodes)) {
        if (key === normalized || key.startsWith(`${normalized}/`)) delete nextNodes[key];
      }
      for (const key of Object.keys(nextExpanded)) {
        if (key === normalized || key.startsWith(`${normalized}/`)) delete nextExpanded[key];
      }
      set({ nodes: nextNodes, expanded: nextExpanded });
    }

    // Only reload listings we actually hold (root is always held once a workspace is open).
    if (nodes[parent] && (parent === "" || expanded[parent])) {
      void get().loadDirectory(parent);
    }
  },

  applyRename: async (from, to) => {
    const moveKey = (key: string): string => (key === from ? to : key.startsWith(`${from}/`) ? `${to}${key.slice(from.length)}` : key);
    const { nodes, expanded, selectedPath } = get();
    // Listings under the old path are dropped (they reload when shown); expansion follows.
    const nextNodes: Record<string, DirNode> = {};
    for (const [key, node] of Object.entries(nodes)) if (moveKey(key) === key) nextNodes[key] = node;
    const nextExpanded: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(expanded)) nextExpanded[moveKey(key)] = value;
    set({ nodes: nextNodes, expanded: nextExpanded, selectedPath: selectedPath ? moveKey(selectedPath) : selectedPath });
    // Expanded folders that moved are listed again at their new place.
    const moved = Object.keys(nextExpanded).filter((key) => key === to || key.startsWith(`${to}/`));
    await Promise.all([...moved.map((key) => get().loadDirectory(key)), get().reloadFolders([parentOf(from), parentOf(to)])]);
  },

  applyDelete: async (path) => {
    const { nodes, expanded, selectedPath } = get();
    const inside = (key: string): boolean => key === path || key.startsWith(`${path}/`);
    const nextNodes = { ...nodes };
    const nextExpanded = { ...expanded };
    for (const key of Object.keys(nextNodes)) if (inside(key)) delete nextNodes[key];
    for (const key of Object.keys(nextExpanded)) if (inside(key)) delete nextExpanded[key];
    set({ nodes: nextNodes, expanded: nextExpanded, selectedPath: selectedPath && inside(selectedPath) ? null : selectedPath });
    await get().reloadFolders([parentOf(path)]);
  },

  reloadFolders: async (paths) => {
    const { nodes, expanded } = get();
    const held = [...new Set(paths)].filter((p) => nodes[p] && (p === "" || expanded[p]));
    await Promise.all(held.map((p) => get().loadDirectory(p)));
  },
}));

/** Flatten the tree into visible rows (pre-order, respecting expansion). */
export function selectTreeRows(state: Pick<WorkspaceState, "nodes" | "expanded">): TreeRow[] {
  const rows: TreeRow[] = [];
  const walk = (dirPath: string, depth: number): void => {
    const node = state.nodes[dirPath];
    if (!node) return;
    for (const entry of node.entries) {
      const path = joinPath(dirPath, entry.name);
      const expanded = entry.isDirectory && !!state.expanded[path];
      rows.push({
        path,
        name: entry.name,
        depth,
        isDirectory: entry.isDirectory,
        isSymlink: entry.isSymlink,
        expanded,
        loading: expanded && state.nodes[path]?.status === "loading",
      });
      if (expanded) walk(path, depth + 1);
    }
  };
  walk("", 0);
  return rows;
}
