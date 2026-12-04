import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ServerUrlWatcher,
  buildRunCommand,
  checkPreviewUrl,
  createDebouncer,
  detectDevCommand,
  detectPackageManager,
  extractServerUrl,
  isOpenableExternally,
  isRelevantChange,
  shouldReloadOnChange,
  stripAnsi,
} from "./previewLogic";

const pkg = (scripts: Record<string, string>): string => JSON.stringify({ name: "demo", scripts });

describe("detectDevCommand", () => {
  it("prefers dev, then start, then serve", () => {
    expect(detectDevCommand(pkg({ start: "node a.js", dev: "vite", serve: "x" }), [])).toMatchObject({ kind: "script", dev: { script: "dev" } });
    expect(detectDevCommand(pkg({ serve: "http-server", start: "node a.js" }), [])).toMatchObject({ kind: "script", dev: { script: "start" } });
    expect(detectDevCommand(pkg({ serve: "http-server", test: "vitest" }), [])).toMatchObject({ kind: "script", dev: { script: "serve" } });
  });

  it("detects the package manager from the lockfile", () => {
    expect(detectPackageManager(["pnpm-lock.yaml", "package.json"])).toBe("pnpm");
    expect(detectPackageManager(["yarn.lock"])).toBe("yarn");
    expect(detectPackageManager(["package-lock.json"])).toBe("npm");
    expect(detectPackageManager(["bun.lockb"])).toBe("bun");
    expect(detectPackageManager(["package.json"])).toBe("npm");
    const r = detectDevCommand(pkg({ dev: "vite" }), ["yarn.lock"]);
    expect(r).toMatchObject({ kind: "script", dev: { packageManager: "yarn", command: "yarn dev" } });
  });

  it("builds Windows-safe shims for cmd/PowerShell", () => {
    expect(buildRunCommand("npm", "dev", true)).toBe("npm.cmd run dev");
    expect(buildRunCommand("pnpm", "start", false)).toBe("pnpm run start");
    expect(buildRunCommand("yarn", "dev", true)).toBe("yarn.cmd dev");
    expect(buildRunCommand("bun", "dev", true)).toBe("bun run dev");
  });

  it("flags hot-reloading dev servers", () => {
    const vite = detectDevCommand(pkg({ dev: "vite --port 3000" }), []);
    const plain = detectDevCommand(pkg({ dev: "node server.js" }), []);
    expect(vite.kind === "script" && vite.dev.hotReload).toBe(true);
    expect(plain.kind === "script" && plain.dev.hotReload).toBe(false);
  });

  it("falls back to static or none", () => {
    expect(detectDevCommand(null, ["index.html"])).toEqual({ kind: "static" });
    expect(detectDevCommand(null, ["README.md"])).toEqual({ kind: "none", reason: "no-package-json" });
    expect(detectDevCommand(pkg({ test: "vitest" }), ["index.html"])).toEqual({ kind: "static" });
    expect(detectDevCommand(pkg({ test: "vitest" }), [])).toEqual({ kind: "none", reason: "no-dev-script" });
    expect(detectDevCommand("{not json", [])).toEqual({ kind: "none", reason: "invalid-package-json" });
    expect(detectDevCommand(JSON.stringify({ scripts: { dev: 42 } }), [])).toEqual({ kind: "none", reason: "no-dev-script" });
  });
});

describe("checkPreviewUrl", () => {
  it("accepts loopback http URLs", () => {
    expect(checkPreviewUrl("http://localhost:3000")).toEqual({ ok: true, url: "http://localhost:3000/" });
    expect(checkPreviewUrl("http://127.0.0.1:5173/app?x=1")).toEqual({ ok: true, url: "http://127.0.0.1:5173/app?x=1" });
    expect(checkPreviewUrl("http://[::1]:8080")).toEqual({ ok: true, url: "http://[::1]:8080/" });
    expect(checkPreviewUrl("  localhost:4321 ")).toEqual({ ok: true, url: "http://localhost:4321/" });
  });

  it("refuses everything else", () => {
    expect(checkPreviewUrl("")).toMatchObject({ ok: false, reason: "empty" });
    expect(checkPreviewUrl("https://example.com")).toMatchObject({ ok: false, reason: "not-loopback" });
    expect(checkPreviewUrl("https://localhost:3000")).toMatchObject({ ok: false, reason: "not-loopback" });
    expect(checkPreviewUrl("http://localhost.evil.com:3000")).toMatchObject({ ok: false, reason: "not-loopback" });
    expect(checkPreviewUrl("http://evil.com/?http://localhost:3000")).toMatchObject({ ok: false, reason: "not-loopback" });
    expect(checkPreviewUrl("http://localhost:3000@evil.com")).toMatchObject({ ok: false, reason: "not-loopback" });
    expect(checkPreviewUrl("http://user:pw@localhost:3000")).toMatchObject({ ok: false, reason: "not-loopback" });
    expect(checkPreviewUrl("http://10.0.0.5:3000")).toMatchObject({ ok: false, reason: "not-loopback" });
    expect(checkPreviewUrl("javascript:alert(1)")).toMatchObject({ ok: false });
    expect(checkPreviewUrl("file:///C:/x.html")).toMatchObject({ ok: false, reason: "not-loopback" });
    expect(checkPreviewUrl("http://")).toMatchObject({ ok: false, reason: "invalid" });
  });

  it("refuses the app's own origin", () => {
    expect(checkPreviewUrl("http://localhost:5173/", "http://localhost:5173")).toMatchObject({ ok: false, reason: "app-origin" });
    expect(checkPreviewUrl("http://localhost:3000/", "http://localhost:5173").ok).toBe(true);
  });

  it("only hands http(s) to the browser", () => {
    expect(isOpenableExternally("https://example.com")).toBe(true);
    expect(isOpenableExternally("file:///etc/passwd")).toBe(false);
    expect(isOpenableExternally("nonsense")).toBe(false);
  });
});

describe("server URL extraction", () => {
  it("strips ANSI and finds the first loopback URL", () => {
    const vite = "\u001b[32m  ➜  \u001b[39m\u001b[1mLocal\u001b[22m:   \u001b[36mhttp://localhost:\u001b[1m5173\u001b[22m/\u001b[39m\r\n";
    expect(stripAnsi(vite)).toContain("http://localhost:5173/");
    expect(extractServerUrl(vite)).toBe("http://localhost:5173/");
    expect(extractServerUrl("ready - started server on 0.0.0.0:3000, url: http://127.0.0.1:3000.")).toBe("http://127.0.0.1:3000/");
    expect(extractServerUrl("Listening on http://0.0.0.0:8080")).toBe("http://localhost:8080/");
    expect(extractServerUrl("docs at https://vitejs.dev and http://example.com:80")).toBeNull();
    expect(extractServerUrl("Network: http://192.168.1.4:5173")).toBeNull();
  });

  it("waits for a full line across chunks", () => {
    const watcher = new ServerUrlWatcher();
    expect(watcher.push("> node server.js\r\nLocal: http://local")).toBeNull();
    expect(watcher.push("host:51")).toBeNull();
    expect(watcher.push("73/\r\n")).toBe("http://localhost:5173/");
  });
});

describe("reload decision", () => {
  const base = { reloadOnSave: true, hotReload: false, hasPage: true, relativePath: "src/index.html", isDirectory: false };

  it("reloads on relevant source changes", () => {
    expect(shouldReloadOnChange(base)).toBe(true);
    expect(shouldReloadOnChange({ ...base, relativePath: "styles\\site.css" })).toBe(true);
  });

  it("skips when off, hot-reloading, idle, a directory or an ignored path", () => {
    expect(shouldReloadOnChange({ ...base, reloadOnSave: false })).toBe(false);
    expect(shouldReloadOnChange({ ...base, hotReload: true })).toBe(false);
    expect(shouldReloadOnChange({ ...base, hasPage: false })).toBe(false);
    expect(shouldReloadOnChange({ ...base, isDirectory: true })).toBe(false);
    expect(isRelevantChange("node_modules/x/index.js")).toBe(false);
    expect(isRelevantChange(".git/index")).toBe(false);
    expect(isRelevantChange("dist/app.js")).toBe(false);
    expect(isRelevantChange("server.log")).toBe(false);
    expect(isRelevantChange("")).toBe(false);
  });

  describe("debouncer", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("coalesces bursts into one trailing call", () => {
      const fn = vi.fn();
      const d = createDebouncer(fn, 300);
      d.trigger();
      vi.advanceTimersByTime(200);
      d.trigger();
      vi.advanceTimersByTime(299);
      expect(fn).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it("can be cancelled", () => {
      const fn = vi.fn();
      const d = createDebouncer(fn, 300);
      d.trigger();
      d.cancel();
      vi.advanceTimersByTime(1000);
      expect(fn).not.toHaveBeenCalled();
    });
  });
});
