import { chromium, type Browser, type Page } from "@playwright/test";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { trackTempDir } from "./tempCleanup";

/**
 * E2E launcher for the Rust (Tauri) desktop app.
 *
 * Each launch starts the real `conflux_desktop.exe` with:
 *   - its own data folder (`CONFLUX_DATA_DIR`) and WebView2 profile, so tests never touch a
 *     developer's real CONFLUX profile and can't interfere with each other;
 *   - a free WebView2 DevTools port, which Playwright attaches to over CDP.
 *
 * The returned `app` keeps the small surface the specs used with Electron
 * (`firstWindow()`, `windows()`, `close()`), so most specs need no changes.
 *
 * The binary must embed the built renderer (`pnpm --filter @conflux/desktop build:e2e`),
 * or point `CONFLUX_E2E_EXE` at another build.
 */
const appRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const appExe =
  process.env["CONFLUX_E2E_EXE"] ?? join(appRoot, "src-tauri", "target", "e2e", "debug", "conflux_desktop.exe");

export interface TauriApp {
  firstWindow(): Promise<Page>;
  windows(): Page[];
  process(): ChildProcess;
  /** Graceful close (WM_CLOSE), then force after a grace period. Keeps the data folder. */
  close(): Promise<void>;
}

export interface LaunchedApp {
  app: TauriApp;
  userDataDir: string;
  close: () => Promise<void>;
}

export async function createTempUserDataDir(): Promise<string> {
  return trackTempDir(await mkdtemp(join(tmpdir(), "conflux-e2e-")));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

async function waitForCdp(port: number, child: ChildProcess, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`CONFLUX exited during start-up (code ${child.exitCode}).`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`CONFLUX did not expose its WebView within ${timeoutMs} ms.`);
}

function appPages(browser: Browser): Page[] {
  return browser
    .contexts()
    .flatMap((c) => c.pages())
    .filter((p) => !p.url().startsWith("devtools://"));
}

function isAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

export async function launchApp(extraArgs: string[] = [], userDataDir?: string, env?: Record<string, string>): Promise<LaunchedApp> {
  if (!existsSync(appExe)) {
    throw new Error(`CONFLUX binary not found at ${appExe}. Run \`pnpm --filter @conflux/desktop build:e2e\` first.`);
  }
  const dir = userDataDir ?? (await createTempUserDataDir());
  const port = await freePort();

  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) childEnv[key] = value;
  // The default model is Auto, which uses any model key it finds (developer fallbacks in the
  // environment included). Specs run on the offline mock unless they pass a key in `env`
  // (the live team test does), so a key exported in this shell never reaches the app.
  for (const name of ["ANTHROPIC_API_KEY", "GROQ_API_KEY", "OPENROUTER_API_KEY", "NVIDIA_API_KEY"]) {
    delete childEnv[name];
    delete childEnv[`CONFLUX_${name}`];
  }
  // Debug-build hook: integrations may reach the specs' 127.0.0.1 mock servers. On by default;
  // a spec that checks the shipped SSRF policy passes `CONFLUX_E2E_ALLOW_LOOPBACK: "0"`.
  childEnv["CONFLUX_E2E_ALLOW_LOOPBACK"] = "1";
  Object.assign(childEnv, env ?? {}, {
    CONFLUX_DATA_DIR: dir,
    WEBVIEW2_USER_DATA_FOLDER: join(dir, "webview2"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    // Debug-build hook: URLs the app would open in the browser are written here instead.
    CONFLUX_E2E_OPEN_EXTERNAL_LOG: join(dir, "opened-urls.txt"),
  });

  const child = spawn(appExe, extraArgs, { env: childEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: false });
  const logs: string[] = [];
  child.stdout?.on("data", (d: Buffer) => logs.push(d.toString()));
  child.stderr?.on("data", (d: Buffer) => logs.push(d.toString()));
  // Debug aid: keep each instance's output (Rust logs) in a file.
  const logDir = process.env["CONFLUX_E2E_APP_LOG_DIR"];
  if (logDir) {
    const file = join(logDir, `app-${port}.log`);
    const append = (d: Buffer) => void appendFile(file, d).catch(() => undefined);
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
  }

  try {
    await waitForCdp(port, child, 60_000);
  } catch (error) {
    if (isAlive(child)) child.kill();
    throw new Error(`${(error as Error).message}\n--- app output ---\n${logs.join("").slice(-4000)}`);
  }
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);

  const app: TauriApp = {
    async firstWindow() {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        // The WebView starts on about:blank and then navigates to the app; only hand over the
        // app page once React has rendered, so specs never race that first navigation.
        const page = appPages(browser).find((p) => p.url().startsWith("http://tauri.localhost") || p.url().startsWith("tauri://"));
        if (page) {
          try {
            await page.waitForLoadState("load");
            await page.waitForFunction(() => (document.getElementById("root")?.childElementCount ?? 0) > 0, undefined, { timeout: 20_000 });
            return page;
          } catch {
            // navigated again mid-wait: look for the page afresh
          }
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("The CONFLUX window never appeared.");
    },
    windows: () => appPages(browser),
    process: () => child,
    async close() {
      if (!isAlive(child)) return;
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      // WM_CLOSE first so the app exits cleanly (crash marker cleared, processes reaped).
      try {
        execFileSync("taskkill", ["/PID", String(child.pid)], { stdio: "ignore" });
      } catch {
        // already gone
      }
      const graceful = await Promise.race([exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 8_000))]);
      if (!graceful && isAlive(child)) {
        try {
          execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
        } catch {
          // already gone
        }
        await exited;
      }
    },
  };

  return {
    app,
    userDataDir: dir,
    close: async () => {
      await app.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}
