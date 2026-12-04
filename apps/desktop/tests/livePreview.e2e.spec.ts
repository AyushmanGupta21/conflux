import { test, expect, type Frame, type Page } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { openCommandPalette } from "./helpers/palette";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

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

/** A tiny non-HMR dev server: serves page.html fresh on every request and prints its URL. */
function serverSource(port: number): string {
  return `const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const server = http.createServer((req, res) => {
  const html = fs.readFileSync(path.join(__dirname, "page.html"), "utf8");
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(html);
});
// No host: dual-stack, so both localhost (::1) and 127.0.0.1 answer.
server.listen(${port}, () => {
  console.log("\\u001b[32mready\\u001b[39m  Local: \\u001b[36mhttp://localhost:${port}\\u001b[39m");
});
`;
}

const page = (heading: string): string => `<!doctype html><html><head><title>demo</title></head><body><h1 id="title">${heading}</h1></body></html>`;

async function previewFrame(window: Page, port: number): Promise<Frame> {
  let found: Frame | undefined;
  await expect
    .poll(
      () => {
        found = window.frames().find((f) => f.url().includes(`:${port}`));
        return !!found;
      },
      { timeout: 30_000, intervals: [250, 500, 1000] },
    )
    .toBe(true);
  return found as Frame;
}

test.describe("live preview", () => {
  test("starts the dev server, frames it, reloads on save, resizes and refuses remote URLs", async () => {
    test.setTimeout(240_000);
    const port = await freePort();
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await writeFile(join(projectDir, "package.json"), JSON.stringify({ name: "preview-demo", private: true, scripts: { dev: "node server.js" } }, null, 2));
    await writeFile(join(projectDir, "server.js"), serverSource(port));
    await writeFile(join(projectDir, "page.html"), page("Hello from preview"));
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "preview-demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();
    try {
      // The workbench is up (the bottom panel is closed in a fresh layout; the preview opens it with its terminal).
      await expect(window.getByTestId("explorer-workspace-name")).toBeVisible({ timeout: 30_000 });

      // Open the preview from the command palette.
      await openCommandPalette(window);
      await window.locator("#quick-open-input").fill(">live preview");
      const command = window.locator("[data-testid='command-preview.open']");
      await expect(command).toContainText("Preview: Open live preview");
      await command.click();
      const pane = window.getByTestId("preview-pane");
      await expect(pane).toBeVisible();

      // The dev script is detected; start it through the integrated terminal.
      const start = window.getByTestId("preview-start-cta");
      await expect(start).toBeVisible({ timeout: 15_000 });
      await start.click();
      // Commands typed into the terminal do not need approval today; tolerate one if policy adds it.
      const approve = window.locator("#agent-approve-btn, [id^='approve-btn-']").first();
      if (await approve.isVisible({ timeout: 2_000 }).catch(() => false)) await approve.click();

      await expect(window.locator(".terminal-tab-title", { hasText: "Preview: dev" })).toBeVisible({ timeout: 15_000 });
      await expect(window.getByTestId("preview-url")).toHaveValue(`http://localhost:${port}/`, { timeout: 60_000 });

      const frameEl = window.getByTestId("preview-frame");
      await expect(frameEl).toHaveAttribute("sandbox", "allow-scripts allow-forms allow-same-origin allow-popups allow-modals");
      await expect(frameEl).toHaveAttribute("referrerpolicy", "no-referrer");
      const framed = window.frameLocator("[data-testid='preview-frame']");
      await expect(framed.locator("#title")).toHaveText("Hello from preview", { timeout: 30_000 });

      // The framed page is cross-origin and gets no Tauri bridge: it cannot reach the app's IPC.
      const frame = await previewFrame(window, port);
      const isolation = await frame.evaluate(() => {
        // `globalThis` is the framed page's window (the spec's `window` names the app Page).
        const w = globalThis as unknown as Record<string, unknown>;
        let parentReadable = true;
        try {
          void (globalThis as unknown as Window).parent.document.title;
        } catch {
          parentReadable = false;
        }
        return {
          internals: typeof w["__TAURI_INTERNALS__"],
          ipc: typeof w["ipc"],
          isTauri: typeof w["isTauri"],
          conflux: typeof w["conflux"],
          parentReadable,
        };
      });
      // WebView2 runs Tauri's bootstrap script in every frame, so the bridge object exists in
      // the framed page; what matters is that the app's API is absent and that every IPC call
      // from this (localhost) origin is refused.
      expect(isolation).toMatchObject({ conflux: "undefined", parentReadable: false });
      const calls = await frame.evaluate(async () => {
        const internals = (globalThis as unknown as Record<string, { invoke?: (cmd: string, args: unknown) => Promise<unknown> } | undefined>)["__TAURI_INTERNALS__"];
        if (!internals?.invoke) return ["no-bridge"];
        const attempt = async (channel: string, request: unknown): Promise<string> => {
          try {
            const r = await internals.invoke!("ipc", { channel, request });
            return `answered:${JSON.stringify(r).slice(0, 200)}`;
          } catch (e) {
            return `refused:${String(e).slice(0, 200)}`;
          }
        };
        return [await attempt("app:ping", null), await attempt("workspace:getCurrent", null)];
      });
      console.log("[livePreview] IPC from the framed page:", calls);
      for (const c of calls) expect(c === "no-bridge" || c.startsWith("refused:"), c).toBe(true);

      // Saving a file reloads the (non-HMR) server's page.
      const reloadsBefore = Number(await frameEl.getAttribute("data-reload"));
      await writeFile(join(projectDir, "page.html"), page("Edited and reloaded"));
      await expect(framed.locator("#title")).toHaveText("Edited and reloaded", { timeout: 30_000 });
      expect(Number(await frameEl.getAttribute("data-reload"))).toBeGreaterThan(reloadsBefore);

      // Device width: Mobile is 390 px wide.
      await window.getByTestId("preview-device-mobile").click();
      await expect(window.getByTestId("preview-device-mobile")).toHaveAttribute("aria-pressed", "true");
      await expect
        .poll(async () => Math.round((await window.getByTestId("preview-device").boundingBox())?.width ?? 0), { timeout: 5_000 })
        .toBeLessThanOrEqual(392);
      await window.getByTestId("preview-device-desktop").click();

      // A remote URL is never framed; it can only be opened in the browser.
      const address = window.getByTestId("preview-url");
      await address.fill("https://example.com/");
      await address.press("Enter");
      await expect(window.getByTestId("preview-refused")).toBeVisible();
      await expect(window.getByTestId("preview-frame")).toHaveCount(0);
      await window.getByTestId("preview-refused-open-browser").click();
      await expect
        .poll(async () => readFile(join(userDataDir, "opened-urls.txt"), "utf8").catch(() => ""), { timeout: 10_000 })
        .toContain("https://example.com/");

      // Back to the local server, then stop it.
      await address.fill(`localhost:${port}`);
      await address.press("Enter");
      await expect(framed.locator("#title")).toHaveText("Edited and reloaded", { timeout: 30_000 });
      await window.getByTestId("preview-stop").click();
      await expect(window.locator(".terminal-tab-title", { hasText: "Preview: dev" })).toHaveCount(0, { timeout: 15_000 });
      await expect(window.getByTestId("preview-start")).toBeEnabled();
    } finally {
      await close();
    }
  });

  test("shows the no-dev-server state for a static project", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await writeFile(join(projectDir, "index.html"), page("Static"));
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "static-demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();
    try {
      // The workbench is up (the bottom panel is closed in a fresh layout; the preview opens it with its terminal).
      await expect(window.getByTestId("explorer-workspace-name")).toBeVisible({ timeout: 30_000 });
      await openCommandPalette(window);
      await window.locator("#quick-open-input").fill(">live preview");
      await window.locator("[data-testid='command-preview.open']").click();
      await expect(window.getByTestId("preview-no-dev-server")).toContainText("No dev server found", { timeout: 15_000 });
      await expect(window.getByTestId("preview-start")).toBeDisabled();
    } finally {
      await close();
    }
  });
});
