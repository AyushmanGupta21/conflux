import { test, expect } from "@playwright/test";
import { openCommandPalette } from "./helpers/palette";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { openFromSettingsMenu } from "./helpers/settingsMenu";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("command palette & toolchain", () => {
  test("opens command palette, filters commands, and executes action", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    await writeFile(join(projectDir, "README.md"), "# Palette Test");
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "palette-demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // Click Commands button
    await openCommandPalette(window);

    // Verify modal is visible with command indicator
    const modal = window.locator("#quick-open-modal");
    await expect(modal).toBeVisible();

    const input = window.locator("#quick-open-input");
    await expect(input).toBeVisible();
    await input.focus();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(">");

    // Type "Source Control" to filter commands (VS Code: "View: Show Source Control")
    await input.fill(">Source Control");

    // Command should appear
    const gitCommand = window.locator("[data-testid='command-view.showGit']");
    await expect(gitCommand).toBeVisible({ timeout: 5000 });
    await expect(gitCommand).toContainText("View: Show Source Control");

    // Execute command by clicking it
    await gitCommand.click();

    // Modal closes
    await expect(modal).not.toBeVisible();

    // Git sidebar tab should now be active
    const gitTab = window.getByTestId("sidebar-tab-git");
    await expect(gitTab).toHaveAttribute("aria-selected", "true");

    await close();
  });

  test("opens toolchain manager modal, displays probed tools, and closes", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "toolchain-demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // Click Toolchain button
    await openFromSettingsMenu(window, "#toolchain-btn");

    // Modal should be visible
    const modal = window.locator("#toolchain-modal");
    await expect(modal).toBeVisible({ timeout: 5000 });

    // Header title
    await expect(modal.getByRole("heading", { name: "Toolchain Manager" })).toBeVisible();

    // At least Git and Node should be listed (they run in our dev environment)
    const gitRow = window.locator("[data-testid='toolchain-row-git']");
    await expect(gitRow).toBeVisible({ timeout: 8000 });

    const nodeRow = window.locator("[data-testid='toolchain-row-node']");
    await expect(nodeRow).toBeVisible({ timeout: 8000 });

    // Close modal via Escape
    await window.keyboard.press("Escape");
    await expect(modal).not.toBeVisible();

    await close();
  });
});
