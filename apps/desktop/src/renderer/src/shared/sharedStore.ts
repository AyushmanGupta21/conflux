import { create } from "zustand";
import type { CloudPresenceMember, CloudProjectDetail, CloudProjectSummary, CloudRealtimeStatus } from "@conflux/ipc";
import { toast } from "../components/ui/toaster";

interface SharedStore {
  signedIn: boolean;
  projects: CloudProjectSummary[];
  loading: boolean;
  error: string | null;
  selectedProjectId: string | null;
  detail: CloudProjectDetail | null;
  detailLoading: boolean;
  createDialogOpen: boolean;
  /** Whether the create dialog starts with "link the open folder" ticked (opened to link it). */
  createLinksFolder: boolean;
  /** Teammates present per project (ephemeral, from the realtime channel). */
  presence: Record<string, CloudPresenceMember[]>;
  realtimeStatus: CloudRealtimeStatus;

  init: () => () => void;
  linkWorkspace: (projectId: string, workspaceId: string | null) => Promise<void>;
  loadProjects: (refresh?: boolean) => Promise<void>;
  select: (projectId: string | null) => Promise<void>;
  reloadDetail: (sync?: boolean) => Promise<void>;
  /** Creates a project; with `linkWorkspaceId`, links that folder to it right away. */
  createProject: (name: string, description?: string, linkWorkspaceId?: string) => Promise<boolean>;
  createTask: (title: string) => Promise<void>;
  setStatus: (taskId: string, status: string, blockedReason?: string) => Promise<void>;
  taskAction: (taskId: string, action: "claim" | "complete") => Promise<void>;
  setCreateDialogOpen: (open: boolean, opts?: { linkFolder?: boolean }) => void;
}

let initialized = false;

/** Renderer state for shared (server) projects; all I/O goes through the main process. */
export const useSharedStore = create<SharedStore>((set, get) => ({
  signedIn: false,
  projects: [],
  loading: false,
  error: null,
  selectedProjectId: null,
  detail: null,
  detailLoading: false,
  createDialogOpen: false,
  createLinksFolder: false,
  presence: {},
  realtimeStatus: "disconnected",

  init: () => {
    if (initialized) return () => undefined;
    initialized = true;
    void get().loadProjects(true);
    const offCloud = window.conflux.events.onCloudChanged((change) => {
      if (change.kind === "conflict" && change.message) {
        toast.warning("A shared change was not applied", { description: change.message });
      }
      if (change.kind === "projects") void get().loadProjects(false);
      const selected = get().selectedProjectId;
      if (selected && (change.projectId === selected || change.projectId === null)) void get().reloadDetail(false);
      else if (change.projectId) void get().loadProjects(false);
    });
    const offAuth = window.conflux.events.onAuthStateChanged(({ state }) => {
      const signedIn = state.status === "signed_in";
      if (signedIn !== get().signedIn) {
        set({ signedIn, ...(signedIn ? {} : { projects: [], detail: null, selectedProjectId: null }) });
        if (signedIn) void get().loadProjects(true);
      }
    });
    const offPresence = window.conflux.events.onCloudPresence(({ projectId, members }) =>
      set((st) => ({ presence: { ...st.presence, [projectId]: members } })),
    );
    let statusEvent = false;
    const offStatus = window.conflux.events.onCloudRealtimeStatus(({ status }) => {
      statusEvent = true;
      set({ realtimeStatus: status });
    });
    // The event only reports changes: the channel may have gone live before this window
    // listened, which would show "Offline" while live. Ask once (an event that arrives first wins).
    void window.conflux.cloud.getRealtimeStatus?.()?.then(
      (r) => {
        if (r.ok && !statusEvent) set({ realtimeStatus: r.data.status });
      },
      () => undefined,
    );
    return () => {
      initialized = false;
      offCloud();
      offAuth();
      offPresence();
      offStatus();
    };
  },

  loadProjects: async (refresh = false) => {
    set({ loading: true, error: null });
    const r = await window.conflux.cloud.listProjects({ refresh });
    if (!r.ok) {
      set({ loading: false, error: r.error.message });
      return;
    }
    set({ loading: false, signedIn: r.data.signedIn, projects: r.data.projects });
  },

  select: async (projectId) => {
    set({ selectedProjectId: projectId, detail: null });
    if (projectId) {
      set({ detailLoading: true });
      const cached = await window.conflux.cloud.getProject({ projectId, watch: true });
      if (cached.ok && get().selectedProjectId === projectId) set({ detail: cached.data.detail });
      await get().reloadDetail(true);
    }
  },

  reloadDetail: async (sync = false) => {
    const projectId = get().selectedProjectId;
    if (!projectId) return;
    const r = await window.conflux.cloud.getProject({ projectId, sync });
    if (get().selectedProjectId !== projectId) return;
    if (!r.ok) {
      set({ detailLoading: false, error: r.error.message });
      return;
    }
    if (!r.data.detail) {
      set({ detailLoading: false, detail: null, selectedProjectId: null });
      toast.info("You no longer have access to that project.");
      void get().loadProjects(false);
      return;
    }
    set({ detailLoading: false, detail: r.data.detail });
  },

  createProject: async (name, description, linkWorkspaceId) => {
    const r = await window.conflux.cloud.createProject(description ? { name, description } : { name });
    if (!r.ok) {
      toast.error("Could not create the project", { description: r.error.message });
      return false;
    }
    set({ createDialogOpen: false });
    if (linkWorkspaceId) {
      // The project exists either way; a failed link is reported and can be retried with Link.
      const linked = await window.conflux.cloud.linkWorkspace({ projectId: r.data.projectId, workspaceId: linkWorkspaceId });
      if (!linked.ok) toast.error("Created the project, but could not link the folder", { description: linked.error.message });
    }
    await get().loadProjects(false);
    await get().select(r.data.projectId);
    toast.success(`Created ${name}`);
    return true;
  },

  createTask: async (title) => {
    const projectId = get().selectedProjectId;
    if (!projectId) return;
    const r = await window.conflux.cloud.createTask({ projectId, title });
    if (!r.ok) toast.error("Could not add the task", { description: r.error.message });
    await get().reloadDetail(false);
  },

  setStatus: async (taskId, status, blockedReason) => {
    const projectId = get().selectedProjectId;
    if (!projectId) return;
    const r = await window.conflux.cloud.updateTask({
      projectId,
      taskId,
      patch: { status: status as never, ...(blockedReason ? { blocked_reason: blockedReason } : {}) },
    });
    if (!r.ok) toast.error("Could not update the task", { description: r.error.message });
    await get().reloadDetail(false);
  },

  taskAction: async (taskId, action) => {
    const projectId = get().selectedProjectId;
    if (!projectId) return;
    const r = await window.conflux.cloud.taskAction({ projectId, taskId, action });
    if (!r.ok) toast.error("Could not update the task", { description: r.error.message });
    await get().reloadDetail(false);
  },

  linkWorkspace: async (projectId, workspaceId) => {
    const r = await window.conflux.cloud.linkWorkspace({ projectId, workspaceId });
    if (!r.ok) toast.error("Could not link the folder", { description: r.error.message });
    await get().loadProjects(false);
    await get().reloadDetail(false);
  },

  setCreateDialogOpen: (open, opts) => set(open ? { createDialogOpen: true, createLinksFolder: opts?.linkFolder === true } : { createDialogOpen: false }),
}));
