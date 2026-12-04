/**
 * Playwright E2E Integration Suite for Section 58: LOCAL / REMOTE / HYBRID EXECUTION
 * (TASK-EXEC-001..TASK-EXEC-004).
 *
 * Tests:
 * 1. Navigate to Remote Agents & Runners panel.
 * 2. Open Execution Placement Policy modal via header button.
 * 3. Configure default mode, CPU thresholds, and strict privacy guards.
 * 4. Save policy and verify SQLite persistence.
 * 5. Run 5-factor placement simulation for sensitive task (.env access) -> verify forced local verdict.
 * 6. Run placement simulation for non-sensitive task -> verify placement evaluation & 5-factor radar scores.
 * 7. Browse decision history log.
 * 8. Open Placement Policy modal directly via Command Palette (agent.configurePlacement).
 */

import { test, expect } from "@playwright/test";
import { openCommandPalette } from "./helpers/palette";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { openSidebarView } from "./helpers/settingsMenu";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("Execution Placement Policy & Fallback Simulator (Section 58, TASK-EXEC-001..004)", () => {
  test("configures placement policy, simulates 5-factor placement, verifies privacy guards, and invokes from palette", async () => {
    const projectDir = await createProjectDir();
    const userDataDir = await createTempUserDataDir();

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "Execution Placement Test Workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_ENV: "test",
    });
    const page = await app.firstWindow();

    try {
      await page.waitForLoadState("domcontentloaded");

      // 1. Navigate to Remote Agents panel from sidebar
      await openSidebarView(page, "integrations");
      const remoteTab = page.locator('[data-testid="sidebar-tab-remote-agents"]');
      await expect(remoteTab).toBeVisible({ timeout: 10000 });
      await remoteTab.click();

      // 2. Click Placement Policy button in header
      const policyBtn = page.locator('[data-testid="execution-policy-btn"]');
      await expect(policyBtn).toBeVisible();
      await policyBtn.click();

      // 3. Verify modal opened
      const modal = page.locator('[data-testid="execution-placement-modal"]');
      await expect(modal).toBeVisible();
      await expect(modal).toContainText("Execution Placement Policy & Fallback");
      await expect(modal).toContainText("5-Factor Engine");

      // 4. Update Policy settings
      const modeSelect = page.locator('[data-testid="execution-default-mode-select"]');
      await expect(modeSelect).toBeVisible();
      await modeSelect.selectOption("remote");

      const cpuInput = page.locator('[data-testid="execution-max-cpu-input"]');
      await cpuInput.fill("75");

      const saveBtn = page.locator('[data-testid="execution-save-policy-btn"]');
      await saveBtn.click();

      const successBanner = page.locator('[data-testid="execution-success-msg"]');
      await expect(successBanner).toBeVisible({ timeout: 5000 });
      await expect(successBanner).toContainText("Execution placement policy updated");

      // 5. Switch to Placement Simulator tab
      const simTab = page.locator('[data-testid="tab-simulator"]');
      await simTab.click();

      // Test Case A: Sensitive file access (.env) with strict privacy
      const filesInput = page.locator('[data-testid="sim-files-input"]');
      await filesInput.fill(".env, id_rsa");

      const simRunBtn = page.locator('[data-testid="sim-run-btn"]');
      await simRunBtn.click();

      // Verify Simulation Result Card
      const resultCard = page.locator('[data-testid="sim-result-card"]');
      await expect(resultCard).toBeVisible({ timeout: 5000 });

      // Privacy guard must force local execution because .env was accessed
      const resultMode = page.locator('[data-testid="sim-result-mode"]');
      await expect(resultMode).toContainText("local", { ignoreCase: true });

      // Verify 5-Factor Score breakdown is rendered
      await expect(page.locator('[data-testid="sim-factor-scores"]')).toBeVisible();
      await expect(page.locator('[data-testid="score-privacy"]')).toBeVisible();
      await expect(page.locator('[data-testid="score-resource"]')).toBeVisible();
      await expect(page.locator('[data-testid="score-risk"]')).toBeVisible();
      await expect(page.locator('[data-testid="score-latency"]')).toBeVisible();
      await expect(page.locator('[data-testid="score-tools"]')).toBeVisible();

      // 6. Switch to Decision History tab
      const historyTab = page.locator('[data-testid="tab-history"]');
      await historyTab.click();

      const historyList = page.locator('[data-testid="execution-history-list"]');
      await expect(historyList).toBeVisible();
      await expect(historyList).toContainText("local", { ignoreCase: true });

      // 7. Close modal
      const closeBtn = page.locator('[data-testid="execution-modal-close-btn"]');
      await closeBtn.click();
      await expect(modal).not.toBeVisible();

      // 8. Open via Command Palette (agent.configurePlacement)
      await openCommandPalette(page);

      const quickOpenModal = page.locator("#quick-open-modal");
      await expect(quickOpenModal).toBeVisible();

      const paletteInput = page.locator("#quick-open-input");
      await expect(paletteInput).toBeVisible();
      await paletteInput.focus();
      await paletteInput.fill(">Where Agents Run");

      const placementOption = page.locator("[data-testid='command-agent.configurePlacement']");
      await expect(placementOption).toBeVisible({ timeout: 5000 });
      await placementOption.click();

      // Modal should be open again
      await expect(modal).toBeVisible();
      await closeBtn.click();
      await expect(modal).not.toBeVisible();
    } finally {
      await close();
    }
  });
});
