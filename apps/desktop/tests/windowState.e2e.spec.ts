import { test, expect, type Page } from "@playwright/test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";

/** Same JSON shape the Rust core reads and writes (`src-tauri/src/window_state.rs`). */
interface WindowState {
  x: number;
  y: number;
  width: number;
  height: number;
  isMaximized: boolean;
}

async function seedWindowState(userDataDir: string, state: WindowState): Promise<void> {
  await writeFile(join(userDataDir, "window-state.json"), JSON.stringify(state), "utf-8");
}

async function readWindowStateFile(userDataDir: string): Promise<WindowState> {
  return JSON.parse(await readFile(join(userDataDir, "window-state.json"), "utf-8")) as WindowState;
}

/** The window's own view of its bounds, in logical (CSS) pixels — the unit the state file uses. */
async function bounds(page: Page): Promise<{ x: number; y: number; width: number; height: number }> {
  return page.evaluate(() => ({ x: window.screenX, y: window.screenY, width: window.outerWidth, height: window.outerHeight }));
}

// Windows rounds bounds through the compositor at non-100% scaling; tolerate a few pixels.
function expectCloseTo(actual: number | undefined, expected: number, tolerance = 6): void {
  expect(actual).toBeDefined();
  expect(Math.abs((actual ?? 0) - expected)).toBeLessThanOrEqual(tolerance);
}

test.describe("window state persistence", () => {
  test("restores a previously persisted, safe window position and size", async () => {
    const userDataDir = await createTempUserDataDir();
    await seedWindowState(userDataDir, { x: 50, y: 60, width: 1000, height: 700, isMaximized: false });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();
    const b = await bounds(window);

    expectCloseTo(b.x, 50);
    expectCloseTo(b.y, 60);
    expectCloseTo(b.width, 1000);
    expectCloseTo(b.height, 700);

    await close();
  });

  test("ignores a persisted position that is off every display, but keeps the size", async () => {
    const userDataDir = await createTempUserDataDir();
    await seedWindowState(userDataDir, { x: 99999, y: 99999, width: 1000, height: 700, isMaximized: false });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();
    const b = await bounds(window);

    expect(b.x).toBeLessThan(5000);
    expect(b.y).toBeLessThan(5000);
    expectCloseTo(b.width, 1000);
    expectCloseTo(b.height, 700);

    await close();
  });

  test("persists the window's real bounds and maximized state, and restores maximized", async () => {
    const userDataDir = await createTempUserDataDir();
    await seedWindowState(userDataDir, { x: 120, y: 130, width: 1000, height: 640, isMaximized: false });

    const first = await launchApp([], userDataDir);
    let window = await first.app.firstWindow();
    const before = await bounds(window);

    // Maximize through the real caption button: the window event path writes the state file.
    await window.getByRole("button", { name: "Maximize" }).click();
    await expect.poll(async () => (await readWindowStateFile(userDataDir).catch(() => null))?.isMaximized, { timeout: 5_000 }).toBe(true);
    const persisted = await readWindowStateFile(userDataDir);
    // The last *normal* bounds are kept so un-maximizing restores them.
    expectCloseTo(persisted.x, before.x);
    expectCloseTo(persisted.y, before.y);
    expectCloseTo(persisted.width, before.width);
    expectCloseTo(persisted.height, before.height);
    await first.app.close();

    const second = await launchApp([], userDataDir);
    window = await second.app.firstWindow();
    await expect(window.getByRole("button", { name: "Restore" })).toBeVisible();
    await second.app.close();

    // WebView2 helper processes release the profile a moment after the app exits.
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
});
