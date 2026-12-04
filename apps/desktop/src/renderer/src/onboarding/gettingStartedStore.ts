import { create } from "zustand";

/**
 * Getting started (design plan phase F): whether its dialog is open and whether the person
 * dismissed the finished checklist from the activity bar. The dismissal is remembered on this
 * device (localStorage, like the workbench layout); the steps themselves are never stored, they
 * are derived from the app's state every time.
 */
interface GettingStartedState {
  open: boolean;
  dismissed: boolean;
  setOpen: (open: boolean) => void;
  /** Hide the activity-bar entry (offered once every step is done). */
  dismiss: () => void;
  /** Bring the entry back. */
  restore: () => void;
}

export const GETTING_STARTED_STORAGE_KEY = "conflux.gettingStarted.v1";

function readDismissed(): boolean {
  if (typeof window === "undefined" || !window.localStorage) return false;
  try {
    const raw = window.localStorage.getItem(GETTING_STARTED_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { dismissed?: unknown } | null;
    return parsed?.dismissed === true;
  } catch {
    return false;
  }
}

function writeDismissed(dismissed: boolean): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    window.localStorage.setItem(GETTING_STARTED_STORAGE_KEY, JSON.stringify({ dismissed }));
  } catch {
    // Persistence is best-effort.
  }
}

export const useGettingStartedStore = create<GettingStartedState>((set, get) => ({
  open: false,
  dismissed: readDismissed(),
  setOpen: (open) => {
    if (get().open !== open) set({ open });
  },
  dismiss: () => {
    writeDismissed(true);
    set({ dismissed: true, open: false });
  },
  restore: () => {
    writeDismissed(false);
    set({ dismissed: false });
  },
}));
