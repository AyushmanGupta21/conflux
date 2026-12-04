import { create } from "zustand";

/**
 * Workbench layout + appearance state (TASK-DESIGN-002 shell, docs/ui-ux.md §10-§12).
 *
 * Owns every piece of shell chrome state so no component needs to reach into
 * another's DOM: which side-bar view is active, which bars are open, panel tab,
 * theme and density. Persisted to localStorage so the shell "remembers state".
 */
export type SideBarView =
  | "files"
  | "search"
  | "git"
  | "problems"
  | "coordination"
  | "team"
  | "brain"
  | "provenance"
  | "issues"
  | "ci"
  | "observability"
  | "communication"
  | "deployment"
  | "mcp"
  | "remoteAgents"
  | "integrations"
  | "shared"
  | "chat"
  | "audit";

/**
 * Activity-bar entries: side-bar views plus the agents surface (right auxiliary bar), the live
 * preview pane, the Sessions home, the agents map and the People page (shown over the editor group).
 */
export type ActivityItem = SideBarView | "agents" | "preview" | "sessions" | "agentsMap" | "people";

/**
 * The auxiliary (right) bar's tab: the Team panel (the plan and who is working on it, as on the
 * website) or the Agent panel (your agent sessions). Null: automatic, Team when the folder is
 * linked to a shared project, else Agent.
 */
export type AuxView = "team" | "agent";

export type PanelTab = "terminal" | "problems" | "verification" | "timeline";
export type ThemePreference = "dark" | "light" | "system";
export type Density = "compact" | "standard" | "comfortable";

export interface WorkbenchLayout {
  /** Percent layouts keyed by resizable group id, as react-resizable-panels reports them. */
  [groupId: string]: Record<string, number>;
}

interface WorkbenchState {
  sidebarView: SideBarView;
  sidebarOpen: boolean;
  auxBarOpen: boolean;
  /** The aux bar's chosen tab (persisted); null until the person picks one. */
  auxView: AuxView | null;
  /** Live preview pane beside the editor group. */
  previewOpen: boolean;
  /**
   * The Sessions home is shown in the editor group (design plan phase B). It covers the editors
   * without unmounting them; opening a file hides it. Not persisted: a window opens on it only
   * when no file is open.
   */
  sessionsOpen: boolean;
  /**
   * The agents map is shown in the editor group (design plan phase E), like the Sessions home
   * and never together with it. Opening a file hides it. Not persisted.
   */
  agentsMapOpen: boolean;
  /** The People page is shown in the editor group (design plan phase F); same rules as Sessions. */
  peopleOpen: boolean;
  panelOpen: boolean;
  panelTab: PanelTab;
  panelMaximized: boolean;
  theme: ThemePreference;
  resolvedTheme: "dark" | "light";
  density: Density;
  zenMode: boolean;
  layouts: WorkbenchLayout;

  /** Select an activity-bar item: reveals its view. */
  activate: (item: ActivityItem) => void;
  showSidebarView: (view: SideBarView) => void;
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;
  toggleAuxBar: () => void;
  setAuxBarOpen: (open: boolean) => void;
  /** Show a tab of the aux bar (opens the bar). */
  setAuxView: (view: AuxView) => void;
  setPreviewOpen: (open: boolean) => void;
  setSessionsOpen: (open: boolean) => void;
  setAgentsMapOpen: (open: boolean) => void;
  setPeopleOpen: (open: boolean) => void;
  togglePanel: () => void;
  setPanelOpen: (open: boolean) => void;
  openPanel: (tab: PanelTab) => void;
  setPanelTab: (tab: PanelTab) => void;
  togglePanelMaximized: () => void;
  setTheme: (theme: ThemePreference) => void;
  setDensity: (density: Density) => void;
  toggleZenMode: () => void;
  setLayout: (groupId: string, layout: Record<string, number>) => void;
  /** Re-evaluate system theme (called from a matchMedia listener). */
  syncSystemTheme: () => void;
}

const STORAGE_KEY = "conflux.workbench.v1";

type Persisted = Pick<
  WorkbenchState,
  "sidebarView" | "sidebarOpen" | "auxBarOpen" | "auxView" | "previewOpen" | "panelOpen" | "panelTab" | "theme" | "density" | "layouts"
>;

function readPersisted(): Partial<Persisted> {
  if (typeof window === "undefined" || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Partial<Persisted>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writePersisted(state: WorkbenchState): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    const data: Persisted = {
      sidebarView: state.sidebarView,
      sidebarOpen: state.sidebarOpen,
      auxBarOpen: state.auxBarOpen,
      auxView: state.auxView,
      previewOpen: state.previewOpen,
      panelOpen: state.panelOpen,
      panelTab: state.panelTab,
      theme: state.theme,
      density: state.density,
      layouts: state.layouts,
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Persistence is best-effort.
  }
}

function systemPrefersLight(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-color-scheme: light)").matches;
  } catch {
    return false;
  }
}

function resolveTheme(pref: ThemePreference): "dark" | "light" {
  if (pref === "system") return systemPrefersLight() ? "light" : "dark";
  return pref;
}

function applyDom(theme: "dark" | "light", density: Density): void {
  if (typeof document === "undefined") return;
  document.documentElement.setAttribute("data-theme", theme);
  document.documentElement.setAttribute("data-density", density);
}

const persisted = readPersisted();
const initialTheme: ThemePreference = persisted.theme ?? "dark";
const initialDensity: Density = persisted.density ?? "standard";
applyDom(resolveTheme(initialTheme), initialDensity);

export const useWorkbenchStore = create<WorkbenchState>((set, get) => {
  const commit = (partial: Partial<WorkbenchState>): void => {
    set(partial);
    writePersisted(get());
  };

  return {
    sidebarView: persisted.sidebarView ?? "files",
    sidebarOpen: persisted.sidebarOpen ?? true,
    auxBarOpen: persisted.auxBarOpen ?? true,
    auxView: persisted.auxView === "team" || persisted.auxView === "agent" ? persisted.auxView : null,
    previewOpen: persisted.previewOpen ?? false,
    sessionsOpen: false,
    agentsMapOpen: false,
    peopleOpen: false,
    // Closed in a fresh layout, as on the website (no empty "There are no open terminals" half
    // of the editor); it opens with a terminal or a panel view. A layout the person saved wins.
    panelOpen: persisted.panelOpen ?? false,
    panelTab: persisted.panelTab ?? "terminal",
    panelMaximized: false,
    theme: initialTheme,
    resolvedTheme: resolveTheme(initialTheme),
    density: initialDensity,
    zenMode: false,
    layouts: persisted.layouts ?? {},

    activate: (item) => {
      // Activity-bar items navigate: they reveal their view and never hide it.
      // Hiding is explicit (Ctrl+B, Ctrl+Shift+B, the panel's close button).
      if (item === "agents") {
        commit({ auxBarOpen: true, auxView: "agent" });
        return;
      }
      if (item === "preview") {
        commit({ previewOpen: true });
        return;
      }
      if (item === "sessions") {
        set({ sessionsOpen: true, agentsMapOpen: false, peopleOpen: false });
        return;
      }
      if (item === "agentsMap") {
        set({ agentsMapOpen: true, sessionsOpen: false, peopleOpen: false });
        return;
      }
      if (item === "people") {
        set({ peopleOpen: true, sessionsOpen: false, agentsMapOpen: false });
        return;
      }
      commit({ sidebarView: item, sidebarOpen: true });
    },
    showSidebarView: (view) => commit({ sidebarView: view, sidebarOpen: true }),
    toggleSidebar: () => commit({ sidebarOpen: !get().sidebarOpen }),
    setSidebarOpen: (open) => commit({ sidebarOpen: open }),
    toggleAuxBar: () => commit({ auxBarOpen: !get().auxBarOpen }),
    setAuxBarOpen: (open) => commit({ auxBarOpen: open }),
    setAuxView: (view) => commit({ auxBarOpen: true, auxView: view }),
    setPreviewOpen: (open) => commit({ previewOpen: open }),
    setSessionsOpen: (open) => {
      if (get().sessionsOpen !== open) set(open ? { sessionsOpen: true, agentsMapOpen: false, peopleOpen: false } : { sessionsOpen: false });
    },
    setAgentsMapOpen: (open) => {
      if (get().agentsMapOpen !== open) set(open ? { agentsMapOpen: true, sessionsOpen: false, peopleOpen: false } : { agentsMapOpen: false });
    },
    setPeopleOpen: (open) => {
      if (get().peopleOpen !== open) set(open ? { peopleOpen: true, sessionsOpen: false, agentsMapOpen: false } : { peopleOpen: false });
    },
    togglePanel: () => commit({ panelOpen: !get().panelOpen, panelMaximized: false }),
    setPanelOpen: (open) => commit({ panelOpen: open, panelMaximized: open ? get().panelMaximized : false }),
    openPanel: (tab) => commit({ panelOpen: true, panelTab: tab }),
    setPanelTab: (tab) => commit({ panelTab: tab }),
    togglePanelMaximized: () => commit({ panelMaximized: !get().panelMaximized, panelOpen: true }),
    setTheme: (theme) => {
      const resolved = resolveTheme(theme);
      applyDom(resolved, get().density);
      commit({ theme, resolvedTheme: resolved });
    },
    setDensity: (density) => {
      applyDom(get().resolvedTheme, density);
      commit({ density });
    },
    toggleZenMode: () => set({ zenMode: !get().zenMode }),
    setLayout: (groupId, layout) => commit({ layouts: { ...get().layouts, [groupId]: layout } }),
    syncSystemTheme: () => {
      const { theme, density } = get();
      if (theme !== "system") return;
      const resolved = resolveTheme(theme);
      applyDom(resolved, density);
      set({ resolvedTheme: resolved });
    },
  };
});

/** Subscribe to OS theme changes; returns an unsubscribe function. */
export function initThemeListener(): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  try {
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const handler = (): void => useWorkbenchStore.getState().syncSystemTheme();
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  } catch {
    return () => {};
  }
}
