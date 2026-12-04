// Smoke test for a release (optimised, bundled) CONFLUX build.
//
//   node scripts/smoke-release.mjs [--exe <path>] [--installer <path>] [--version <x.y.z>]
//
// --exe        the app binary to launch (default: src-tauri/target/release/conflux_desktop.exe)
// --installer  an NSIS installer: it is installed silently into a temp folder first and the
//              installed binary is tested, then uninstalled. Use this on CI runners, not on a
//              developer machine (it registers a per-user uninstall entry while it runs).
// --version    expected app version (default: package.json)
//
// Launches the app with an isolated profile, attaches over CDP and checks that the shipped
// build boots, renders, serves the bridge, and keeps its security boundary: no Node in the
// renderer, CSP blocks direct network access, navigation away from the app is refused, and the
// app exits cleanly without leaving child processes behind.
import { chromium } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
// tauri.conf.json takes its version from package.json, the single source of truth.
const expectedVersion = arg("--version") ?? JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const work = mkdtempSync(join(tmpdir(), "conflux-smoke-"));
let exe = arg("--exe") ?? join(root, "src-tauri/target/release/conflux_desktop.exe");
let uninstaller;

let child;

/** Direct children of `pid`. */
function children(pid) {
  try {
    const script = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | ForEach-Object { "$($_.ProcessId)|$($_.Name)" }`;
    const out = execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" });
    return out
      .split(/\r?\n/)
      .filter((l) => l.includes("|"))
      .map((l) => ({ pid: Number(l.split("|")[0]), name: l.split("|")[1].trim() }));
  } catch {
    return [];
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

try {
  const installer = arg("--installer");
  if (installer) {
    check("installer exists", existsSync(installer), installer);
    const dir = join(work, "install");
    // NSIS: /S silent, /D=<dir> must be the last argument and unquoted.
    execFileSync(installer, ["/S", `/D=${dir}`], { stdio: "inherit", windowsVerbatimArguments: true });
    const candidates = ["CONFLUX.exe", "conflux_desktop.exe"].map((f) => join(dir, f));
    exe = candidates.find((p) => existsSync(p)) ?? candidates[0];
    uninstaller = join(dir, "uninstall.exe");
    check("installer placed the app binary", existsSync(exe), exe);
  }
  check("app binary exists", existsSync(exe), exe);

  const port = await freePort();
  const profile = join(work, "profile");
  const env = { ...process.env, CONFLUX_DATA_DIR: profile, WEBVIEW2_USER_DATA_FOLDER: join(profile, "webview2"), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` };
  delete env.ELECTRON_RUN_AS_NODE;

  const started = Date.now();
  child = spawn(exe, [], { env, stdio: "ignore", cwd: dirname(exe) });
  let cdp = false;
  for (let i = 0; i < 150 && !cdp; i++) {
    if (child.exitCode !== null) break;
    try {
      cdp = (await fetch(`http://127.0.0.1:${port}/json/version`)).ok;
    } catch {
      await sleep(200);
    }
  }
  check("app starts and exposes its WebView", cdp);
  if (!cdp) throw new Error("app did not start");

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  let page;
  for (let i = 0; i < 150 && !page; i++) {
    page = browser.contexts().flatMap((c) => c.pages()).find((p) => /^(http:\/\/tauri\.localhost|tauri:)/.test(p.url()));
    if (!page) await sleep(200);
  }
  check("app page loads from the embedded bundle", Boolean(page), page?.url());
  await page.waitForFunction(() => (document.getElementById("root")?.childElementCount ?? 0) > 0, undefined, { timeout: 30_000 });
  check("UI renders", true, `${Date.now() - started} ms to first render`);

  // Bridge calls resolve to the IPC envelope: { ok: true, data } or { ok: false, error }.
  const version = await page.evaluate(() => window.conflux.app.getVersion());
  check("bridge answers (app:getVersion)", version?.ok === true && version.data?.version === expectedVersion, JSON.stringify(version));

  const boundary = await page.evaluate(async () => {
    const out = { require: typeof window.require, process: typeof window.process, fetchBlocked: false };
    try {
      await fetch("https://example.com/");
    } catch {
      out.fetchBlocked = true;
    }
    return out;
  });
  check("renderer has no Node (require/process)", boundary.require === "undefined" && boundary.process === "undefined", JSON.stringify(boundary));
  check("CSP blocks direct network access from the renderer", boundary.fetchBlocked);

  const before = page.url();
  await page.evaluate(() => {
    window.location.href = "https://example.com/";
  });
  await sleep(1500);
  check("navigation away from the app is refused", page.url() === before, page.url());

  await browser.close().catch(() => {});

  // Clean exit on WM_CLOSE, and no orphaned children (WebView2 hosts, shells).
  const kids = children(child.pid);
  const exited = new Promise((r) => child.once("exit", (code) => r(code)));
  execFileSync("taskkill", ["/PID", String(child.pid)], { stdio: "ignore" });
  const code = await Promise.race([exited, sleep(10_000).then(() => "timeout")]);
  check("exits cleanly on close", code !== "timeout", `exit ${code}`);
  if (code === "timeout") execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  // WebView2 hosts wind down asynchronously after the app exits: allow them a few seconds.
  let orphans = kids;
  for (let i = 0; i < 20 && orphans.length; i++) {
    await sleep(500);
    orphans = orphans.filter((k) => isRunning(k.pid));
  }
  check("no child processes left running", orphans.length === 0, orphans.map((k) => `${k.pid} ${k.name}`).join(", ") || `${kids.length} children exited`);
} catch (e) {
  check("smoke run completed", false, e.message);
} finally {
  if (child && child.exitCode === null) {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      // already gone
    }
  }
  if (uninstaller && existsSync(uninstaller)) {
    try {
      execFileSync(uninstaller, ["/S"], { stdio: "inherit" });
    } catch {
      // best effort on throwaway runners
    }
  }
  await sleep(500);
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch (e) {
    console.warn(`could not remove ${work}: ${e.message}`);
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
