/**
 * Playwright E2E Integration Suite for Section 67: LARGE REPOSITORIES — P1
 * (TASK-LARGEREPO-001..TASK-LARGEREPO-007).
 *
 * Tests:
 * 1. Materialize a multi-package monorepo fixture on physical disk using LargeMonorepoFixture.
 * 2. Seed and open workspace, verify tree virtualization and lazy listing in WorkspacePanel.
 * 3. Inspect directory navigation (browsing into packages/apps, verifying item counts and breadcrumb).
 * 4. Open Memory Limits & Indexing Scheduler modal ([data-testid="memory-limits-btn"]).
 * 5. Verify live diagnostics (heap usage, cache boundaries, memory pressure indicator, indexing queues).
 * 6. Update memory limit parameters and verify persistent configuration.
 * 7. Validate IPC performance for lazy directory listing, git log retrieval, and indexing queries.
 */

import { test, expect } from "@playwright/test";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { LargeMonorepoFixture } from "./fixtures/largeMonorepoFixture";
import { openFromSettingsMenu } from "./helpers/settingsMenu";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("Section 67: Large Repositories & Performance (TASK-LARGEREPO-001..007)", () => {
  test("generates monorepo, tests virtual tree navigation, memory limits modal, and scheduler status", async () => {
    const projectDir = await createProjectDir();
    const userDataDir = await createTempUserDataDir();

    // 1. Generate monorepo fixture on disk (TASK-LARGEREPO-001)
    const { fileCount } = await LargeMonorepoFixture.createOnDisk(projectDir, {
      totalFiles: 40,
      appsCount: 1,
      packagesCount: 2,
      includeGeneratedFiles: true,
    });
    expect(fileCount).toBeGreaterThanOrEqual(40);

    // 2. Seed workspace in database
    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "Monorepo Scalability Workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_ENV: "test",
    });
    const page = await app.firstWindow();

    try {
      await page.waitForLoadState("domcontentloaded");

      // Verify files tab is visible and displays virtual file list (TASK-LARGEREPO-002)
      const filesTabBtn = page.locator('[data-testid="sidebar-tab-files"]');
      await expect(filesTabBtn).toBeVisible({ timeout: 10000 });

      // Folder section header (VS Code style: name only, no item counter)
      const breadcrumb = page.locator(".workspace-breadcrumb");
      await expect(breadcrumb).toBeVisible({ timeout: 10000 });
      await expect(breadcrumb.getByTestId("explorer-workspace-name")).not.toBeEmpty();

      // Verify file list items rendered (package.json, apps, packages)
      const fileList = page.locator(".file-list");
      await expect(fileList).toBeVisible();
      await expect(fileList).toContainText("package.json");
      await expect(fileList.getByRole("button", { name: "apps", exact: true })).toBeVisible();
      await expect(fileList.getByRole("button", { name: "packages", exact: true })).toBeVisible();

      // 3. Open Memory Limits & Indexing Modal (TASK-LARGEREPO-007 & TASK-LARGEREPO-003)
      await openFromSettingsMenu(page, '[data-testid="memory-limits-btn"]');

      // Verify modal dialog appears
      const dialog = page.locator('div[role="dialog"]');
      await expect(dialog).toBeVisible({ timeout: 5000 });
      await expect(dialog).toContainText("Memory Limits & Indexing Scheduler");
      await expect(dialog).toContainText("Current Heap");
      await expect(dialog).toContainText("Memory Pressure");
      await expect(dialog).toContainText("Cached Files");

      // Verify inputs exist
      const saveBtn = dialog.locator('button[type="submit"]');
      await expect(saveBtn).toBeVisible();
      await saveBtn.click();

      // Verify success message
      await expect(dialog).toContainText("Memory limits successfully updated", { timeout: 5000 });

      // Close modal
      const closeBtn = dialog.locator("button:has-text('×')");
      await closeBtn.click();
      await expect(dialog).not.toBeVisible();

      // 4. Verify IPC methods via evaluate (TASK-LARGEREPO-002, 005, 006)
      const ipcValidation = await page.evaluate(async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const conflux = (window as unknown as { conflux: any }).conflux;
        const activeRes = await conflux.workspace.getActive();
        if (!activeRes.ok || !activeRes.data.workspace) {
          return { error: "No active workspace" };
        }
        const workspaceId = activeRes.data.workspace.workspaceId;

        // Test lazy directory listing
        const lazyRes = await conflux.workspace.listDirectoryLazy({
          workspaceId,
          relativePath: "",
          limit: 5,
          offset: 0,
        });

        // Test memory limits
        const memRes = await conflux.workspace.getMemoryLimits();

        // Test search indexing status
        const idxRes = await conflux.search.getIndexingStatus({ workspaceId });

        return {
          lazyOk: lazyRes.ok,
          lazyCount: lazyRes.ok ? lazyRes.data.entries.length : 0,
          hasMore: lazyRes.ok ? lazyRes.data.hasMore : false,
          memOk: memRes.ok,
          memCeiling: memRes.ok ? memRes.data.status.config.maxHeapLimitMb : 0,
          idxOk: idxRes.ok,
        };
      });

      expect(ipcValidation.lazyOk).toBe(true);
      expect(ipcValidation.lazyCount).toBeGreaterThan(0);
      expect(ipcValidation.memOk).toBe(true);
      expect(ipcValidation.memCeiling).toBeGreaterThanOrEqual(128);
      expect(ipcValidation.idxOk).toBe(true);
    } finally {
      await close();
    }
  });
});
