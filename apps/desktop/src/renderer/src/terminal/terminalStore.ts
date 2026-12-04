import { startTerminalOutputBuffering } from "./TerminalPane";
import { create } from "zustand";
import type { ShellInfo, WslDistro } from "@conflux/ipc";

export interface TerminalTab {
  id: string;
  title: string;
  shellId: string;
  cwd: string;
  state: "running" | "exited";
  exitCode?: number;
  wslDistro?: string;
}

interface TerminalState {
  workspaceId: string | null;
  sessions: TerminalTab[];
  activeSessionId: string | null;
  availableShells: ShellInfo[];
  defaultShellId: string;
  isLoadingShells: boolean;
  wslDistros: WslDistro[];

  setWorkspace: (workspaceId: string | null) => void;
  loadShells: (workspaceId: string) => Promise<void>;
  loadWslDistros: () => Promise<void>;
  createTerminal: (
    workspaceId: string,
    shellId?: string,
    cwd?: string,
    wslDistro?: string,
    titleOverride?: string,
  ) => Promise<string | null>;
  closeTerminal: (sessionId: string) => Promise<void>;
  /** A terminal whose process ended starts again in its place (same shell, title and WSL distribution). */
  restartTerminal: (workspaceId: string, sessionId: string) => Promise<string | null>;
  setActiveSession: (sessionId: string) => void;
  handleSessionExit: (sessionId: string, exitCode: number) => void;
  disposeAll: () => Promise<void>;
  restoreState: (workspaceId: string) => Promise<void>;
}

export const useTerminalStore = create<TerminalState>((set, get) => ({
  workspaceId: null,
  sessions: [],
  activeSessionId: null,
  availableShells: [],
  defaultShellId: "cmd",
  isLoadingShells: false,
  wslDistros: [],

  setWorkspace: (workspaceId) => {
    const current = get().workspaceId;
    if (current === workspaceId) return;
    set({
      workspaceId,
      sessions: [],
      activeSessionId: null,
      availableShells: [],
    });
    if (workspaceId) {
      void get().loadShells(workspaceId);
      void get().loadWslDistros();
    }
  },

  loadShells: async (workspaceId) => {
    set({ isLoadingShells: true });
    const result = await window.conflux.terminal.listShells({ workspaceId });
    if (result.ok) {
      set({
        availableShells: result.data.shells,
        defaultShellId: result.data.defaultShellId,
        isLoadingShells: false,
      });
    } else {
      set({ isLoadingShells: false });
    }
  },

  loadWslDistros: async () => {
    const result = await window.conflux.wsl.listDistros({});
    if (result.ok) {
      set({ wslDistros: result.data.distros });
    }
  },

  createTerminal: async (workspaceId, shellId, cwd, wslDistro, titleOverride) => {
    const defaultShellId = get().defaultShellId;
    const chosenShellId = shellId ?? defaultShellId;
    const shell = get().availableShells.find((s) => s.id === chosenShellId);
    const title = titleOverride ?? (wslDistro ? `WSL: ${wslDistro}` : shell ? shell.displayName : chosenShellId);

    startTerminalOutputBuffering();
    const result = await window.conflux.terminal.create({
      workspaceId,
      shellId: chosenShellId,
      cwd,
      cols: 80,
      rows: 24,
      wslDistro,
    });

    if (!result.ok) {
      console.error("Failed to create terminal:", result.error.message);
      return null;
    }

    const session: TerminalTab = {
      id: result.data.session.id,
      title,
      shellId: result.data.session.shellId,
      cwd: result.data.session.cwd,
      state: "running",
      ...(wslDistro ? { wslDistro } : {}),
    };

    set((state) => ({
      sessions: [...state.sessions, session],
      activeSessionId: session.id,
    }));

    return session.id;
  },

  closeTerminal: async (sessionId) => {
    await window.conflux.terminal.dispose({ sessionId });
    set((state) => {
      const remaining = state.sessions.filter((s) => s.id !== sessionId);
      let nextActive = state.activeSessionId;
      if (nextActive === sessionId) {
        const lastSession = remaining[remaining.length - 1];
        nextActive = lastSession ? lastSession.id : null;
      }
      return {
        sessions: remaining,
        activeSessionId: nextActive,
      };
    });
  },

  restartTerminal: async (workspaceId, sessionId) => {
    const old = get().sessions.find((s) => s.id === sessionId);
    if (!old) return null;
    const id = await get().createTerminal(workspaceId, old.shellId, undefined, old.wslDistro, old.title);
    if (!id) return null;
    // The new session takes the old one's place in the strip.
    set((state) => {
      const fresh = state.sessions.find((s) => s.id === id);
      if (!fresh) return {};
      const rest = state.sessions.filter((s) => s.id !== id);
      return { sessions: rest.map((s) => (s.id === sessionId ? fresh : s)), activeSessionId: id };
    });
    await window.conflux.terminal.dispose({ sessionId });
    return id;
  },

  setActiveSession: (sessionId) => {
    set({ activeSessionId: sessionId });
  },

  handleSessionExit: (sessionId, exitCode) => {
    set((state) => ({
      sessions: state.sessions.map((s) =>
        s.id === sessionId ? { ...s, state: "exited", exitCode } : s,
      ),
    }));
  },

  disposeAll: async () => {
    const sessions = get().sessions;
    await Promise.all(sessions.map((s) => window.conflux.terminal.dispose({ sessionId: s.id })));
    set({ sessions: [], activeSessionId: null });
  },

  // A PTY process cannot survive the app exiting, so this recreates fresh
  // sessions matching the persisted shell/title/order instead of
  // reconnecting to the original processes.
  restoreState: async (workspaceId) => {
    const result = await window.conflux.terminal.getState({ workspaceId });
    if (!result.ok || !result.data.state || result.data.state.tabs.length === 0) return;

    const { tabs, activeIndex } = result.data.state;
    const createdIds: string[] = [];
    for (const tab of tabs) {
      const id = await get().createTerminal(workspaceId, tab.shellId, undefined, tab.wslDistro, tab.title);
      if (id) createdIds.push(id);
    }

    if (activeIndex !== null && createdIds[activeIndex]) {
      set({ activeSessionId: createdIds[activeIndex] });
    }
  },
}));
