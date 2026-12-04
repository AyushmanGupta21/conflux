import { test, expect } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("search & quick open", () => {
  test("opens quick open modal via search button, searches files, and opens selected file in editor", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    await writeFile(join(projectDir, "README.md"), "# Search Demo");
    await mkdir(join(projectDir, "src"));
    await writeFile(join(projectDir, "src", "app.ts"), "export const app = 'conflux';");
    await writeFile(join(projectDir, "src", "helper.ts"), "export const help = () => true;");

    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // Click Quick Open button
    const quickOpenBtn = window.locator("#quick-open-btn");
    await expect(quickOpenBtn).toBeVisible();
    await quickOpenBtn.click();

    // Verify modal is visible
    const modal = window.locator("#quick-open-modal");
    await expect(modal).toBeVisible();

    const input = window.locator("#quick-open-input");
    await expect(input).toBeFocused();

    // Search for "helper"
    await input.fill("helper");

    // Wait for matching result
    const resultItem = window.locator(".quick-open-item").first();
    await expect(resultItem).toBeVisible({ timeout: 5000 });
    await expect(resultItem).toContainText("src/helper.ts");

    // Click result to open in editor
    await resultItem.click();

    // Modal should close
    await expect(modal).not.toBeVisible();

    // File tab for helper.ts should be open
    await expect(window.getByRole("tab", { name: /helper\.ts/ })).toBeVisible({ timeout: 5000 });

    await close();
  });

  test("shows recently opened files when quick open is triggered with an empty query", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    await writeFile(join(projectDir, "README.md"), "# Search Demo");
    await mkdir(join(projectDir, "src"));
    await writeFile(join(projectDir, "src", "app.ts"), "export const app = 'conflux';");
    await writeFile(join(projectDir, "src", "helper.ts"), "export const help = () => true;");

    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    const quickOpenBtn = window.locator("#quick-open-btn");
    const modal = window.locator("#quick-open-modal");
    const input = window.locator("#quick-open-input");

    // Open helper.ts via search first, so it lands in recent files.
    await quickOpenBtn.click();
    await expect(modal).toBeVisible();
    await input.fill("helper");
    const helperResult = window.locator(".quick-open-item").first();
    await expect(helperResult).toBeVisible({ timeout: 5000 });
    await helperResult.click();
    await expect(modal).not.toBeVisible();

    // Re-open quick open with an empty query — the just-opened file should appear as "recent".
    await quickOpenBtn.click();
    await expect(modal).toBeVisible();
    await expect(input).toHaveValue("");

    const recentItem = window.locator('[data-testid="recent-file-item"]').first();
    await expect(recentItem).toBeVisible({ timeout: 5000 });
    await expect(recentItem).toContainText("src/helper.ts");

    // Clicking it opens the file (already-open tab becomes active) and closes the modal.
    await recentItem.click();
    await expect(modal).not.toBeVisible();
    await expect(window.getByRole("tab", { name: /helper\.ts/ })).toBeVisible();

    await close();
  });

  test("searches symbols across the workspace via Ctrl+T and opens the declaring file", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    await mkdir(join(projectDir, "src"));
    await writeFile(
      join(projectDir, "src", "orders.ts"),
      "export interface OrderResponse {\n  id: string;\n}\n\nexport function fetchOrder(id: string) {\n  return id;\n}\n",
    );

    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // Ensure the renderer window actually has focus before dispatching a
    // global keyboard shortcut — clicking a real element (rather than
    // waiting alone) is what reliably establishes that in this Electron
    // test harness.
    const header = window.locator(".workspace-header");
    await expect(header).toBeVisible();
    await header.click({ position: { x: 8, y: 8 } });
    await window.keyboard.press("Control+t");

    const modal = window.locator("#quick-open-modal");
    await expect(modal).toBeVisible();
    const input = window.locator("#quick-open-input");
    await expect(input).toHaveValue("@");

    await input.fill("@OrderResponse");

    const symbolResult = window.locator(".quick-open-item").first();
    await expect(symbolResult).toBeVisible({ timeout: 5000 });
    await expect(symbolResult).toContainText("OrderResponse");
    await expect(symbolResult).toContainText("interface");
    await expect(symbolResult).toContainText("src/orders.ts");

    await symbolResult.click();
    await expect(modal).not.toBeVisible();
    await expect(window.getByRole("tab", { name: /orders\.ts/ })).toBeVisible({ timeout: 5000 });

    await close();
  });

  test("closes quick open modal with Escape key", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    await window.locator("#quick-open-btn").click();
    const modal = window.locator("#quick-open-modal");
    await expect(modal).toBeVisible();
    await expect(window.locator("#quick-open-input")).toBeFocused();

    // Press Escape
    await window.keyboard.press("Escape");
    await expect(modal).not.toBeVisible();

    await close();
  });
});
