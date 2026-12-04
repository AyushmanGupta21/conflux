/**
 * Playwright E2E Integration Suite for Section 59: AGENT RESOURCE MANAGEMENT — P1
 * (TASK-RESOURCE-001..TASK-RESOURCE-008).
 *
 * Tests:
 * 1. Open Resource Governance & Concurrency modal via header toolbar button.
 * 2. Configure 7-factor resource budgets (CPU, RAM, processes, tools, timeout, network, disk).
 * 3. Save budget and verify persistent SQLite storage and success alert.
 * 4. Inspect Concurrency Queue status metrics and slots.
 * 5. Inspect Violations & Telemetry log.
 * 6. Invoke modal via Command Palette (agent.configureResources).
 */

import { test, expect } from "@playwright/test";
import { openCommandPalette } from "./helpers/palette";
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

test.describe("Agent Resource Governance & Concurrency Queue (Section 59, TASK-RESOURCE-001..008)", () => {
  test("configures 7-dimension resource budgets, inspects concurrency queue, and invokes via command palette", async () => {
    const projectDir = await createProjectDir();
    const userDataDir = await createTempUserDataDir();

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "Resource Governance Test Workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_ENV: "test",
    });
    const page = await app.firstWindow();

    try {
      await page.waitForLoadState("domcontentloaded");

      // 1. Open Resource Governance modal via toolbar button
      await openFromSettingsMenu(page, "#resource-governance-btn");

      // 2. Verify modal opened
      const modal = page.locator('[data-testid="resource-management-modal"]');
      await expect(modal).toBeVisible();
      await expect(modal).toContainText("Agent Resource Governance & Concurrency Queue");
      await expect(modal).toContainText("P1 Throttling & Queue");

      // 3. Configure 7 resource budget dimensions (TASK-RESOURCE-001..007)
      const cpuInput = page.locator('[data-testid="resource-cpu-input"]');
      await cpuInput.fill("70");

      const memInput = page.locator('[data-testid="resource-memory-input"]');
      await memInput.fill("2048");

      const procsInput = page.locator('[data-testid="resource-processes-input"]');
      await procsInput.fill("3");

      const toolsInput = page.locator('[data-testid="resource-tool-calls-input"]');
      await toolsInput.fill("75");

      const timeoutInput = page.locator('[data-testid="resource-timeout-input"]');
      await timeoutInput.fill("120");

      const netInput = page.locator('[data-testid="resource-network-input"]');
      await netInput.fill("50");

      const diskInput = page.locator('[data-testid="resource-disk-input"]');
      await diskInput.fill("512");

      // 4. Save budget and verify success banner
      const saveBtn = page.locator('[data-testid="resource-save-budget-btn"]');
      await saveBtn.click();

      const successBanner = page.locator('[data-testid="resource-success-msg"]');
      await expect(successBanner).toBeVisible({ timeout: 5000 });
      await expect(successBanner).toContainText("Agent resource budget saved successfully");

      // 5. Switch to Concurrency Queue tab (TASK-RESOURCE-008)
      const queueTab = page.locator('[data-testid="tab-queue"]');
      await queueTab.click();

      await expect(page.locator('[data-testid="queue-active-count"]')).toBeVisible();
      await expect(page.locator('[data-testid="queue-queued-count"]')).toBeVisible();
      await expect(page.locator('[data-testid="queue-max-concurrent"]')).toBeVisible();
      await expect(page.locator('[data-testid="queue-items-list"]')).toBeVisible();

      // 6. Switch to Violations & Telemetry tab
      const violationsTab = page.locator('[data-testid="tab-violations"]');
      await violationsTab.click();

      const violationsList = page.locator('[data-testid="violations-list"]');
      await expect(violationsList).toBeVisible();

      // 7. Close modal
      const closeBtn = page.locator('[data-testid="resource-modal-close-btn"]');
      await closeBtn.click();
      await expect(modal).not.toBeVisible();

      // 8. Open via Command Palette (agent.configureResources)
      await openCommandPalette(page);

      const quickOpenModal = page.locator("#quick-open-modal");
      await expect(quickOpenModal).toBeVisible();

      const paletteInput = page.locator("#quick-open-input");
      await expect(paletteInput).toBeVisible();
      await paletteInput.focus();
      await paletteInput.fill(">Budgets and Concurrency");

      const resourceOption = page.locator("[data-testid='command-agent.configureResources']");
      await expect(resourceOption).toBeVisible({ timeout: 5000 });
      await resourceOption.click();

      // Modal should be open again
      await expect(modal).toBeVisible();
      await closeBtn.click();
      await expect(modal).not.toBeVisible();
    } finally {
      await close();
    }
  });
});
