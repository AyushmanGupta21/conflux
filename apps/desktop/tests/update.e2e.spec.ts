import { test, expect } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { openCommandPalette } from "./helpers/palette";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

/**
 * TASK-DESKTOP-023..026: the update dialog in a development (unpackaged) build.
 * The updater must stay disabled here, explain why, and still persist preferences.
 */
test.describe("software update", () => {
  test("explains that development builds do not self-update and persists preferences", async () => {
    const { app, close, userDataDir } = await launchApp();
    const window = await app.firstWindow();

    await window.getByTestId("activity-settings-btn").click();
    await window.getByTestId("settings-update-item").click();

    const dialog = window.getByTestId("update-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("update-status")).toHaveAttribute("data-phase", "unsupported");
    await expect(dialog.getByTestId("update-unsupported-reason")).toContainText("Development build");
    // No update UI leaks into the status bar when there is nothing to act on.
    await expect(window.getByTestId("update-status-item")).toHaveCount(0);

    await expect(dialog.getByTestId("update-mode-ask")).toHaveAttribute("aria-checked", "true");
    await dialog.getByTestId("update-mode-manual").click();
    await expect(dialog.getByTestId("update-mode-manual")).toHaveAttribute("aria-checked", "true");

    await expect
      .poll(async () => JSON.parse(await readFile(join(userDataDir, "update-settings.json"), "utf8")) as unknown)
      .toEqual({ mode: "manual", channel: "stable" });

    // The renderer cannot reach the updater except through the narrow bridge.
    const state = await window.evaluate(async () => {
      const api = (globalThis as unknown as { conflux: { update: { restart: () => Promise<unknown> } } }).conflux;
      return api.update.restart();
    });
    expect(state).toMatchObject({ ok: true, data: { accepted: false } });

    await close();
  });

  test("is reachable from the command palette", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await writeFile(join(projectDir, "README.md"), "# Update Test");
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "update-demo", gitRoot: null });
    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();
    await openCommandPalette(window);
    await window.locator("#quick-open-input").fill(">Check for Updates");
    await window.getByTestId("command-app.checkForUpdates").click();
    await expect(window.getByTestId("update-dialog")).toBeVisible();
    await close();
  });
});
