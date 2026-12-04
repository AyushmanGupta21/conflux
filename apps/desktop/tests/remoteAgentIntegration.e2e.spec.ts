/**
 * Playwright E2E Integration Suite for Section 57: REMOTE AGENTS — P2 (TASK-REMOTE-AGENT-001..008).
 * Tests:
 * 1. Opening Remote Agent Runners dashboard tab from sidebar.
 * 2. Registering a new remote runner with tags and capabilities (TASK-REMOTE-AGENT-001, TASK-REMOTE-AGENT-002).
 * 3. Inspecting generated cryptographic HMAC token credentials and security confirmation.
 * 4. Verifying runner online presence, environment specifications, and capability tags.
 * 5. Triggering runner draining state to gracefully stop dispatching new tasks (TASK-REMOTE-AGENT-002).
 * 6. Inspecting Scoped Capability Leases catalog and Reconciled Execution Results tabs (TASK-REMOTE-AGENT-004, TASK-REMOTE-AGENT-008).
 * 7. Navigating via Command Palette (view.showRemoteAgents).
 * 8. Unregistering runner and cleaning up node resources.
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

test.describe("Remote Agent Runners & Fleet Management (Section 57, TASK-REMOTE-AGENT-001..008)", () => {
  test("registers, inspects credentials, drains, browses leases/results, navigates via palette, and unregisters runner", async () => {
    const projectDir = await createProjectDir();
    const userDataDir = await createTempUserDataDir();

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "Remote Agent Test Workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_ENV: "test",
    });
    const page = await app.firstWindow();

    try {
      await page.waitForLoadState("domcontentloaded");

      // 1. Navigate to Remote Agents tab in secondary sidebar
      await openSidebarView(page, "integrations");
      const remoteTab = page.locator('[data-testid="sidebar-tab-remote-agents"]');
      await expect(remoteTab).toBeVisible({ timeout: 10000 });
      await remoteTab.click();

      // 2. Verify header and initial empty state
      await expect(page.getByText("Remote Agent Runners")).toBeVisible();
      await expect(page.getByText("HMAC & Sandboxed")).toBeVisible();
      await expect(page.locator('[data-testid="no-runners-message"]')).toBeVisible();

      // 3. Open Register Runner modal
      const registerBtn = page.locator('[data-testid="remote-register-runner-btn"]');
      await expect(registerBtn).toBeVisible();
      await registerBtn.click();

      const modal = page.locator('[data-testid="register-runner-modal"]');
      await expect(modal).toBeVisible();

      // 4. Fill in runner registration form
      await page.locator('[data-testid="remote-runner-name-input"]').fill("Cloud Worker 01");
      await page.locator('[data-testid="remote-runner-tags-input"]').fill("linux, docker, gpu");
      await page.locator('[data-testid="remote-runner-caps-input"]').fill("terminal:exec, fs:read, git:commit");

      // 5. Submit registration
      const submitBtn = page.locator('[data-testid="remote-runner-submit-btn"]');
      await submitBtn.click();

      // 6. Verify HMAC cryptographic token generated
      const tokenDisplay = page.locator('[data-testid="remote-runner-token-display"]');
      await expect(tokenDisplay).toBeVisible({ timeout: 5000 });
      const tokenText = await tokenDisplay.textContent();
      expect(tokenText).toBeTruthy();
      expect(tokenText!.length).toBeGreaterThan(16);

      // Close modal by clicking Done
      await page.getByRole("button", { name: "Done" }).click();
      await expect(modal).not.toBeVisible();

      // 7. Verify runner card rendered in list
      const runnerCard = page.locator('[data-testid^="runner-card-"]');
      await expect(runnerCard).toBeVisible({ timeout: 5000 });
      await expect(runnerCard).toContainText("Cloud Worker 01");
      await expect(runnerCard).toContainText("online", { ignoreCase: true });
      await expect(runnerCard).toContainText("#linux");
      await expect(runnerCard).toContainText("#docker");
      await expect(runnerCard).toContainText("#gpu");
      await expect(runnerCard).toContainText("terminal:exec");

      // 8. Drain runner
      const drainBtn = page.locator('[data-testid^="remote-drain-btn-"]');
      await expect(drainBtn).toBeVisible();
      await drainBtn.click();

      // Verify status turns to DRAINING
      await expect(runnerCard).toContainText("draining", { ignoreCase: true, timeout: 5000 });

      // 9. Inspect Active Leases Tab
      const leasesTab = page.locator('[data-testid="remote-tab-leases"]');
      await leasesTab.click();
      await expect(page.locator('[data-testid="no-leases-message"]')).toBeVisible();

      // 10. Inspect Reconciled Results Tab
      const resultsTab = page.locator('[data-testid="remote-tab-results"]');
      await resultsTab.click();
      await expect(page.locator('[data-testid="no-results-message"]')).toBeVisible();

      // Switch back to Runners tab
      const runnersTab = page.locator('[data-testid="remote-tab-runners"]');
      await runnersTab.click();
      await expect(runnerCard).toBeVisible();

      // 11. Command Palette Navigation (view.showRemoteAgents)
      const filesTab = page.locator('[data-testid="sidebar-tab-files"]');
      await filesTab.click();

      await openCommandPalette(page);

      const quickOpenModal = page.locator("#quick-open-modal");
      await expect(quickOpenModal).toBeVisible();

      const paletteInput = page.locator("#quick-open-input");
      await expect(paletteInput).toBeVisible();
      await paletteInput.focus();
      await paletteInput.fill(">Remote");

      const remoteOption = page.locator("[data-testid='command-view.showRemoteAgents']");
      await expect(remoteOption).toBeVisible({ timeout: 5000 });
      await remoteOption.click();

      // Verify back on Remote Agent Runners panel
      await expect(quickOpenModal).not.toBeVisible();
      await expect(page.getByText("Remote Agent Runners")).toBeVisible();

      // 12. Unregister runner
      const unregisterBtn = page.locator('[data-testid^="remote-unregister-btn-"]');
      await expect(unregisterBtn).toBeVisible();
      await unregisterBtn.click();

      // Verify runner is removed and empty state returns
      await expect(page.locator('[data-testid="no-runners-message"]')).toBeVisible({
        timeout: 5000,
      });
      await expect(runnerCard).not.toBeVisible();
    } finally {
      await close();
    }
  });
});
