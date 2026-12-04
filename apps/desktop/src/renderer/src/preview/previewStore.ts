import { create } from "zustand";
import { useTerminalStore } from "../terminal/terminalStore";
import { writeTerminalInput } from "../terminal/terminalInput";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import {
  ServerUrlWatcher,
  checkPreviewUrl,
  detectDevCommand,
  type DevCommand,
  type DevDetection,
  type DeviceWidth,
} from "./previewLogic";

/**
 * Live preview state (one per open workspace).
 *
 * The dev server is never spawned here: "Start dev server" opens an ordinary integrated
 * terminal (`terminal:create`, RBAC `execute:terminal`) and types the detected script into it
 * (`terminal:write`), exactly as if the user had typed it. Its output is watched for the first
 * loopback URL, which is then framed.
 */

export type ServerStatus = "starting" | "running" | "exited";

export interface DevServer {
  sessionId: string;
  command: string;
  hotReload: boolean;
  status: ServerStatus;
  exitCode?: number;
}

export type Refusal = { input: string; url?: string | undefined; reason: "invalid" | "not-loopback" | "app-origin" };

interface PersistedPreview {
  url: string | null;
  device: DeviceWidth;
  reloadOnSave: boolean;
}

interface PreviewState extends PersistedPreview {
  workspaceId: string | null;
  detection: DevDetection | null;
  detecting: boolean;
  detectError: string | null;
  server: DevServer | null;
  startError: string | null;
  refusal: Refusal | null;
  /** Bumped to remount the frame (a cross-origin frame cannot be reloaded from outside). */
  reloadNonce: number;
  /** Time of the last reload caused by a file change (drives the "Updated" dot). */
  changeReloadAt: number | null;

  setWorkspace: (workspaceId: string | null) => void;
  detect: () => Promise<void>;
  startServer: () => Promise<void>;
  stopServer: () => Promise<void>;
  navigate: (input: string) => boolean;
  reload: (reason?: "manual" | "change") => void;
  setDevice: (device: DeviceWidth) => void;
  setReloadOnSave: (on: boolean) => void;
}

const STORAGE_PREFIX = "conflux.preview.v1:";
const DEFAULTS: PersistedPreview = { url: null, device: "desktop", reloadOnSave: true };

function readPersisted(workspaceId: string): PersistedPreview {
  try {
    const raw = window.localStorage.getItem(STORAGE_PREFIX + workspaceId);
    if (!raw) return { ...DEFAULTS };
    const p = JSON.parse(raw) as Partial<PersistedPreview>;
    const url = typeof p.url === "string" && checkPreviewUrl(p.url).ok ? p.url : null;
    const device: DeviceWidth = p.device === "tablet" || p.device === "mobile" ? p.device : "desktop";
    return { url, device, reloadOnSave: typeof p.reloadOnSave === "boolean" ? p.reloadOnSave : true };
  } catch {
    return { ...DEFAULTS };
  }
}

function writePersisted(state: PreviewState): void {
  if (!state.workspaceId) return;
  try {
    const data: PersistedPreview = { url: state.url, device: state.device, reloadOnSave: state.reloadOnSave };
    window.localStorage.setItem(STORAGE_PREFIX + state.workspaceId, JSON.stringify(data));
  } catch {
    // Persistence is best-effort.
  }
}

function isWindows(): boolean {
  return typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
}

/** Subscriptions for the running dev-server terminal. */
let detachServer: (() => void) | null = null;

export const usePreviewStore = create<PreviewState>((set, get) => {
  const commit = (partial: Partial<PreviewState>): void => {
    set(partial);
    writePersisted(get());
  };

  const watchSession = (sessionId: string): void => {
    detachServer?.();
    const watcher = new ServerUrlWatcher();
    const offData = window.conflux.events.onTerminalData((event) => {
      if (event.sessionId !== sessionId) return;
      const server = get().server;
      if (!server || server.sessionId !== sessionId || server.status !== "starting") return;
      const found = watcher.push(event.data);
      if (!found) return;
      set({ server: { ...server, status: "running" }, refusal: null });
      commit({ url: found, reloadNonce: get().reloadNonce + 1 });
    });
    const offExit = window.conflux.events.onTerminalExit((event) => {
      const server = get().server;
      if (event.sessionId !== sessionId || !server || server.sessionId !== sessionId) return;
      set({ server: { ...server, status: "exited", exitCode: event.exitCode } });
    });
    detachServer = () => {
      offData();
      offExit();
      detachServer = null;
    };
  };

  return {
    ...DEFAULTS,
    workspaceId: null,
    detection: null,
    detecting: false,
    detectError: null,
    server: null,
    startError: null,
    refusal: null,
    reloadNonce: 0,
    changeReloadAt: null,

    setWorkspace: (workspaceId) => {
      if (get().workspaceId === workspaceId) return;
      // The terminal store drops (and the backend disposes) the old workspace's sessions.
      detachServer?.();
      set({
        workspaceId,
        ...(workspaceId ? readPersisted(workspaceId) : DEFAULTS),
        detection: null,
        detectError: null,
        server: null,
        startError: null,
        refusal: null,
        changeReloadAt: null,
      });
    },

    detect: async () => {
      const workspaceId = get().workspaceId;
      if (!workspaceId) return;
      set({ detecting: true, detectError: null });
      const [listing, pkg] = await Promise.all([
        window.conflux.workspace.listDirectoryLazy({ workspaceId, relativePath: "", limit: 500 }),
        window.conflux.workspace.readFile({ workspaceId, relativePath: "package.json" }),
      ]);
      if (get().workspaceId !== workspaceId) return;
      if (!listing.ok) {
        set({ detecting: false, detectError: listing.error.message });
        return;
      }
      const names = listing.data.entries.filter((e) => e.isFile).map((e) => e.name);
      const hasPackageJson = names.includes("package.json");
      if (hasPackageJson && !pkg.ok) {
        set({ detecting: false, detectError: `Could not read package.json: ${pkg.error.message}` });
        return;
      }
      const detection = detectDevCommand(hasPackageJson && pkg.ok ? pkg.data.content : null, names, { windowsShell: isWindows() });
      set({ detecting: false, detection });
    },

    startServer: async () => {
      const { workspaceId, server } = get();
      if (!workspaceId || (server && server.status !== "exited")) return;
      if (!get().detection) await get().detect();
      const detection = get().detection;
      if (!detection || detection.kind !== "script") return;
      const dev: DevCommand = detection.dev;

      set({ startError: null });
      const terminal = useTerminalStore.getState();
      const sessionId = await terminal.createTerminal(workspaceId, undefined, undefined, undefined, `Preview: ${dev.script}`);
      if (!sessionId) {
        set({ startError: "Could not open a terminal for the dev server. Check that you can run commands in this project." });
        return;
      }
      if (get().workspaceId !== workspaceId) return;
      // Show the terminal so the command (and anything it asks) is visible to the user.
      useWorkbenchStore.getState().openPanel("terminal");
      set({ server: { sessionId, command: dev.command, hotReload: dev.hotReload, status: "starting" }, refusal: null });
      watchSession(sessionId);
      writeTerminalInput(sessionId, `${dev.command}\r`);
    },

    stopServer: async () => {
      const server = get().server;
      if (!server) return;
      detachServer?.();
      set({ server: null });
      await useTerminalStore.getState().closeTerminal(server.sessionId);
    },

    navigate: (input) => {
      const check = checkPreviewUrl(input, window.location.origin);
      if (check.ok) {
        commit({ url: check.url, refusal: null, reloadNonce: get().reloadNonce + 1 });
        return true;
      }
      if (check.reason === "empty") return false;
      set({ refusal: { input: input.trim(), url: check.url, reason: check.reason } });
      return false;
    },

    reload: (reason = "manual") => {
      if (!get().url) return;
      set({ reloadNonce: get().reloadNonce + 1, changeReloadAt: reason === "change" ? Date.now() : get().changeReloadAt });
    },

    setDevice: (device) => commit({ device }),
    setReloadOnSave: (on) => commit({ reloadOnSave: on }),
  };
});
