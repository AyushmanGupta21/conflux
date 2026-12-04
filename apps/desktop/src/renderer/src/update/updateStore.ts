import { create } from "zustand";
import type { RestartBlocker, UpdateSettings, UpdateState } from "@conflux/ipc";

interface UpdateStoreState {
  state: UpdateState | null;
  error: string | null;
  busy: "check" | "download" | "restart" | "settings" | null;
  lastBlockers: RestartBlocker[];
  dialogOpen: boolean;

  /** Loads the current state and subscribes to main-process changes. Returns the unsubscribe. */
  init: () => () => void;
  check: () => Promise<void>;
  download: () => Promise<void>;
  restart: (whenIdle?: boolean) => Promise<boolean>;
  cancelRestart: () => Promise<void>;
  updateSettings: (patch: Partial<UpdateSettings>) => Promise<void>;
  setDialogOpen: (open: boolean) => void;
}

/** Renderer view of the auto-update pipeline (docs/deployment.md #95-#101). */
export const useUpdateStore = create<UpdateStoreState>((set) => ({
  state: null,
  error: null,
  busy: null,
  lastBlockers: [],
  dialogOpen: false,

  init: () => {
    void window.conflux.update.getState().then((result) => {
      if (result.ok) set({ state: result.data.state });
      else set({ error: result.error.message });
    });
    return window.conflux.events.onUpdateStateChanged(({ state }) => set({ state }));
  },

  check: async () => {
    set({ busy: "check", error: null });
    const result = await window.conflux.update.check();
    set(result.ok ? { busy: null, state: result.data.state } : { busy: null, error: result.error.message });
  },

  download: async () => {
    set({ busy: "download", error: null });
    const result = await window.conflux.update.download();
    set(result.ok ? { busy: null, state: result.data.state } : { busy: null, error: result.error.message });
  },

  restart: async (whenIdle = false) => {
    set({ busy: "restart", error: null });
    const result = await window.conflux.update.restart({ whenIdle });
    if (!result.ok) {
      set({ busy: null, error: result.error.message });
      return false;
    }
    set({ busy: null, state: result.data.state, lastBlockers: result.data.blockers });
    return result.data.accepted;
  },

  cancelRestart: async () => {
    const result = await window.conflux.update.cancelRestart();
    if (result.ok) set({ state: result.data.state });
  },

  updateSettings: async (patch) => {
    set({ busy: "settings", error: null });
    const result = await window.conflux.update.updateSettings(patch);
    set(result.ok ? { busy: null, state: result.data.state } : { busy: null, error: result.error.message });
  },

  setDialogOpen: (open) => set({ dialogOpen: open, ...(open ? { error: null, lastBlockers: [] } : {}) }),
}));
