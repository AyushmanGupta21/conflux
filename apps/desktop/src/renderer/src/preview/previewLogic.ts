/**
 * Pure logic behind the Live preview panel: which dev command to run, which URLs may be
 * framed, how to find the server URL in terminal output, and when a file change should
 * reload the frame. Kept free of React/IPC so it is unit-tested directly.
 */

export type PackageManager = "pnpm" | "yarn" | "npm" | "bun";

export interface DevCommand {
  /** Script name from package.json (`dev`, `start` or `serve`). */
  script: string;
  packageManager: PackageManager;
  /** Shell line typed into the terminal, e.g. `pnpm run dev`. */
  command: string;
  /** True when the script runs a server that hot-reloads on its own (Vite, Next, …). */
  hotReload: boolean;
}

export type DevDetection =
  | { kind: "script"; dev: DevCommand }
  /** No runnable script, but an `index.html` exists: a plain static project. */
  | { kind: "static" }
  | { kind: "none"; reason: "no-package-json" | "no-dev-script" | "invalid-package-json" };

const SCRIPT_ORDER = ["dev", "start", "serve"] as const;

/** Lockfile → package manager, most specific first. */
const LOCKFILES: Array<[string, PackageManager]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lockb", "bun"],
  ["bun.lock", "bun"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
];

/** Tools whose dev servers push updates to the page themselves (HMR / live reload). */
const HOT_RELOAD_TOOLS =
  /\b(vite|next|nuxt|astro|remix|webpack(-dev-server| serve)|react-scripts|parcel|svelte-kit|vue-cli-service|ng serve|gatsby|live-server|browser-sync|eleventy|@11ty|docusaurus|expo|storybook|rsbuild|rspack|umi|quasar|solid-start)\b/i;

export function detectPackageManager(rootFileNames: readonly string[]): PackageManager {
  const names = new Set(rootFileNames);
  for (const [file, pm] of LOCKFILES) if (names.has(file)) return pm;
  return "npm";
}

/**
 * Builds the shell line for a script. `windowsShell` selects the `.cmd` shims, which run under
 * both cmd and PowerShell regardless of the PowerShell execution policy (`npm.ps1` may be blocked).
 */
export function buildRunCommand(pm: PackageManager, script: string, windowsShell: boolean): string {
  const bin = windowsShell && pm !== "bun" ? `${pm}.cmd` : pm;
  return pm === "yarn" ? `${bin} ${script}` : `${bin} run ${script}`;
}

export function detectDevCommand(
  packageJsonText: string | null,
  rootFileNames: readonly string[],
  options: { windowsShell?: boolean } = {},
): DevDetection {
  const hasIndexHtml = rootFileNames.some((n) => n.toLowerCase() === "index.html");
  if (packageJsonText === null) return hasIndexHtml ? { kind: "static" } : { kind: "none", reason: "no-package-json" };

  let scripts: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(packageJsonText);
    if (parsed && typeof parsed === "object" && "scripts" in parsed) {
      const s = (parsed as { scripts?: unknown }).scripts;
      if (s && typeof s === "object" && !Array.isArray(s)) scripts = s as Record<string, unknown>;
    }
  } catch {
    return hasIndexHtml ? { kind: "static" } : { kind: "none", reason: "invalid-package-json" };
  }

  for (const script of SCRIPT_ORDER) {
    const body = scripts[script];
    if (typeof body !== "string" || body.trim() === "") continue;
    const packageManager = detectPackageManager(rootFileNames);
    return {
      kind: "script",
      dev: {
        script,
        packageManager,
        command: buildRunCommand(packageManager, script, options.windowsShell ?? false),
        hotReload: HOT_RELOAD_TOOLS.test(body),
      },
    };
  }
  return hasIndexHtml ? { kind: "static" } : { kind: "none", reason: "no-dev-script" };
}

export type UrlCheck =
  | { ok: true; url: string }
  | { ok: false; reason: "empty" | "invalid" | "not-loopback" | "app-origin"; url?: string };

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Validates a user/terminal-supplied URL for framing. Only plain `http:` on a loopback host
 * may be framed (it must match the CSP `frame-src`); anything else may only be opened in the
 * system browser. `appOrigin` (the renderer's own origin) is refused so a dev build served
 * from localhost can never frame itself same-origin.
 */
export function checkPreviewUrl(input: string, appOrigin?: string): UrlCheck {
  const trimmed = input.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  // Accept a bare "localhost:3000" by assuming http.
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  const href = parsed.href;
  if (parsed.protocol !== "http:" || !LOOPBACK_HOSTS.has(parsed.hostname) || parsed.username || parsed.password) {
    return { ok: false, reason: "not-loopback", url: href };
  }
  if (appOrigin && parsed.origin === appOrigin) return { ok: false, reason: "app-origin", url: href };
  return { ok: true, url: href };
}

/** True for `http(s):` URLs that may be handed to the system browser. */
export function isOpenableExternally(url: string): boolean {
  try {
    const p = new URL(url);
    return p.protocol === "http:" || p.protocol === "https:";
  } catch {
    return false;
  }
}

// CSI / OSC / single-char escape sequences.
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]|\u009b[0-?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

const URL_IN_OUTPUT = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):\d{2,5}(?:\/[^\s"'<>]*)?/i;

/**
 * Finds the first loopback server URL in (possibly ANSI-coloured) terminal output.
 * `0.0.0.0` (bind-all) is rewritten to `localhost`. Returns null when none is present.
 */
export function extractServerUrl(output: string): string | null {
  const match = URL_IN_OUTPUT.exec(stripAnsi(output));
  if (!match) return null;
  const raw = match[0].replace(/[).,;:]+$/, "").replace("://0.0.0.0", "://localhost");
  const check = checkPreviewUrl(raw);
  return check.ok ? check.url : null;
}

/**
 * Accumulates terminal output until a server URL appears. Chunks can split a URL (or an
 * escape sequence) in two, so a bounded tail of previous output is kept and re-scanned.
 */
export class ServerUrlWatcher {
  private tail = "";
  constructor(private readonly maxTail = 4096) {}

  push(chunk: string): string | null {
    this.tail = (this.tail + chunk).slice(-this.maxTail);
    // Only scan complete lines plus the current partial one; a URL is never matched until its
    // line ends (or more text follows), so "http://localhost:51" is not taken for :5173.
    const lastBreak = Math.max(this.tail.lastIndexOf("\n"), this.tail.lastIndexOf("\r"));
    const complete = lastBreak >= 0 ? this.tail.slice(0, lastBreak + 1) : "";
    return extractServerUrl(complete);
  }
}

/** Paths whose changes never trigger a reload: dependencies, VCS data and build output. */
const IGNORED_SEGMENTS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".vite",
  "coverage",
  "target",
  ".conflux",
]);

export function isRelevantChange(relativePath: string): boolean {
  const segments = relativePath.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) return false;
  if (segments.some((s) => IGNORED_SEGMENTS.has(s))) return false;
  const name = segments[segments.length - 1] ?? "";
  // Editor swap/backup files and logs.
  if (/(~|\.swp|\.tmp|\.log)$/i.test(name)) return false;
  return true;
}

export interface ReloadDecisionInput {
  reloadOnSave: boolean;
  /** Dev server reloads the page itself. */
  hotReload: boolean;
  /** A URL is loaded in the frame. */
  hasPage: boolean;
  relativePath: string;
  isDirectory: boolean;
}

export function shouldReloadOnChange(input: ReloadDecisionInput): boolean {
  if (!input.reloadOnSave || input.hotReload || !input.hasPage || input.isDirectory) return false;
  return isRelevantChange(input.relativePath);
}

/** Trailing-edge debounce with explicit cancel, for coalescing bursts of file events. */
export function createDebouncer(fn: () => void, waitMs: number): { trigger: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    trigger: () => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        fn();
      }, waitMs);
    },
    cancel: () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}

export type DeviceWidth = "desktop" | "tablet" | "mobile";

export const DEVICE_WIDTHS: Record<DeviceWidth, number | null> = {
  desktop: null,
  tablet: 768,
  mobile: 390,
};
