import { create } from "zustand";

export type MotionPreference = "system" | "reduced" | "full";

interface MotionState {
  preference: MotionPreference;
  systemPrefersReduced: boolean;
  isReducedMotion: boolean;
  setPreference: (pref: MotionPreference) => void;
  initSystemListener: () => () => void;
}

const STORAGE_KEY = "conflux_motion_preference";

function applyDomAttribute(isReduced: boolean): void {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.setAttribute("data-motion", isReduced ? "reduced" : "full");
  }
}

function getInitialSystemPreference(): boolean {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    try {
      return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch {
      return false;
    }
  }
  return false;
}

function getInitialUserPreference(): MotionPreference {
  if (typeof window !== "undefined" && window.localStorage) {
    try {
      const stored = window.localStorage.getItem(STORAGE_KEY);
      if (stored === "system" || stored === "reduced" || stored === "full") {
        return stored;
      }
    } catch {
      return "system";
    }
  }
  return "system";
}

const initialSystem = getInitialSystemPreference();
const initialPref = getInitialUserPreference();
const initialReduced = initialPref === "reduced" || (initialPref === "system" && initialSystem);
applyDomAttribute(initialReduced);

export const useMotionStore = create<MotionState>((set, get) => ({
  preference: initialPref,
  systemPrefersReduced: initialSystem,
  isReducedMotion: initialReduced,

  setPreference: (pref: MotionPreference) => {
    const { systemPrefersReduced } = get();
    const isReduced = pref === "reduced" || (pref === "system" && systemPrefersReduced);
    if (typeof window !== "undefined" && window.localStorage) {
      try {
        window.localStorage.setItem(STORAGE_KEY, pref);
      } catch {
        // ignore
      }
    }
    applyDomAttribute(isReduced);
    set({
      preference: pref,
      isReducedMotion: isReduced,
    });
  },

  initSystemListener: () => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return () => {};
    }

    try {
      const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
      const handler = (e: MediaQueryListEvent) => {
        const systemReduced = e.matches;
        const currentPref = get().preference;
        const isReduced = currentPref === "reduced" || (currentPref === "system" && systemReduced);
        applyDomAttribute(isReduced);
        set({
          systemPrefersReduced: systemReduced,
          isReducedMotion: isReduced,
        });
      };

      if (typeof mediaQuery.addEventListener === "function") {
        mediaQuery.addEventListener("change", handler);
        return () => mediaQuery.removeEventListener("change", handler);
      } else if (typeof mediaQuery.addListener === "function") {
        // fallback for older browsers
        mediaQuery.addListener(handler);
        return () => mediaQuery.removeListener(handler);
      }
    } catch {
      // fallback
    }

    return () => {};
  },
}));
