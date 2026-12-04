import { create } from "zustand";
import type { AuthDeviceSession, AuthState } from "@conflux/ipc";

interface AccountStore {
  state: AuthState | null;
  sessions: AuthDeviceSession[];
  sessionsLoading: boolean;
  busy: "signIn" | "signOut" | "revoke" | null;
  error: string | null;
  dialogOpen: boolean;
  bannerDismissed: boolean;

  init: () => () => void;
  signIn: (apiUrl?: string) => Promise<void>;
  cancelSignIn: () => Promise<void>;
  signOut: () => Promise<void>;
  loadSessions: () => Promise<void>;
  revokeSession: (sessionId: string) => Promise<void>;
  setDialogOpen: (open: boolean) => void;
  dismissBanner: () => void;
}

/** Renderer view of the CONFLUX account (TASK-AUTH-001..007). Holds no tokens. */
export const useAccountStore = create<AccountStore>((set, get) => ({
  state: null,
  sessions: [],
  sessionsLoading: false,
  busy: null,
  error: null,
  dialogOpen: false,
  bannerDismissed: false,

  init: () => {
    void window.conflux.auth.getState().then((r) => {
      if (r.ok) set({ state: r.data.state });
    });
    return window.conflux.events.onAuthStateChanged(({ state }) => {
      const previous = get().state?.status;
      set({ state, ...(state.status === "expired" && previous !== "expired" ? { bannerDismissed: false } : {}) });
    });
  },

  signIn: async (apiUrl) => {
    set({ busy: "signIn", error: null });
    const r = await window.conflux.auth.signIn(apiUrl ? { apiUrl } : {});
    set(r.ok ? { busy: null, state: r.data.state } : { busy: null, error: r.error.message });
  },

  cancelSignIn: async () => {
    const r = await window.conflux.auth.cancelSignIn();
    if (r.ok) set({ state: r.data.state });
  },

  signOut: async () => {
    set({ busy: "signOut", error: null });
    const r = await window.conflux.auth.signOut();
    set(r.ok ? { busy: null, state: r.data.state, sessions: [] } : { busy: null, error: r.error.message });
  },

  loadSessions: async () => {
    set({ sessionsLoading: true, error: null });
    const r = await window.conflux.auth.listSessions();
    set(r.ok ? { sessionsLoading: false, sessions: r.data.sessions } : { sessionsLoading: false, error: r.error.message });
  },

  revokeSession: async (sessionId) => {
    set({ busy: "revoke", error: null });
    const r = await window.conflux.auth.revokeSession({ sessionId });
    set(r.ok ? { busy: null, sessions: r.data.sessions } : { busy: null, error: r.error.message });
  },

  setDialogOpen: (open) => set({ dialogOpen: open, ...(open ? { error: null } : {}) }),
  dismissBanner: () => set({ bannerDismissed: true }),
}));
