/**
 * Playwright E2E Integration Suite for Section 61: OFFLINE — P1
 * (TASK-OFFLINE-001..TASK-OFFLINE-008).
 *
 * Tests:
 * 1. Inspect discrete offline status indicator in header toolbar (#offline-status-indicator).
 * 2. Open Offline Resilience & Sync Recovery modal.
 * 3. Simulate offline network connectivity state transition (TASK-OFFLINE-001, TASK-OFFLINE-002).
 * 4. Queue safe local actions in persistent offline mutation queue (TASK-OFFLINE-006).
 * 5. Inspect Screen 29 (Offline Work Recovery) pending mutations list.
 * 6. Inspect TASK-OFFLINE-008 Security & Policy TTL expiration & privilege downgrade status.
 * 7. Restore connectivity and trigger reconnect reconciliation (TASK-OFFLINE-007).
 * 8. Invoke offline recovery modal via Command Palette (offline.viewStatus).
 */

import { test, expect } from "@playwright/test";
import { openCommandPalette } from "./helpers/palette";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("Offline Resilience & Sync Reconciliation (Section 61, TASK-OFFLINE-001..008)", () => {
  test("detects offline, queues mutations, inspects policy TTL, reconciles on reconnect, and opens from palette", async () => {
    const projectDir = await createProjectDir();
    const userDataDir = await createTempUserDataDir();

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "Offline Sync Test Workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_ENV: "test",
    });
    const page = await app.firstWindow();

    try {
      await page.waitForLoadState("domcontentloaded");

      // 1. While online with nothing queued the status bar stays quiet (VS Code style):
      //    the connectivity indicator is not rendered at all.
      const indicator = page.locator("#offline-status-indicator");
      await expect(page.getByRole("contentinfo", { name: "Status bar" })).toBeVisible({ timeout: 10000 });
      await expect(indicator).toHaveCount(0);

      // 2. Open the Offline modal from the command palette ("Offline: Show Sync Status")
      await openCommandPalette(page);
      await page.locator("#quick-open-input").fill(">Show Sync Status");
      await page.locator("[data-testid='command-offline.viewStatus']").click();

      const modal = page.locator('[data-testid="offline-recovery-modal"]');
      await expect(modal).toBeVisible();
      await expect(modal).toContainText("Offline Resilience & Sync Recovery");

      // 3. Switch to Network Simulator tab and force offline mode (TASK-OFFLINE-001, TASK-OFFLINE-002)
      const simulatorTab = page.locator('[data-testid="tab-simulator"]');
      await simulatorTab.click();

      const forceOfflineBtn = page.locator('[data-testid="btn-sim-offline"]');
      await forceOfflineBtn.click();

      await expect(modal).toContainText("P1 Offline (SIM)");

      // 4. Close modal and verify header indicator updates to Offline
      const closeBtn = page.locator('[data-testid="offline-modal-close-btn"]');
      await closeBtn.click();
      await expect(modal).not.toBeVisible();

      await expect(indicator).toBeVisible();
      await expect(indicator).toHaveAttribute("data-connectivity", "offline");
      await expect(indicator).toContainText("Offline");

      // 5. Queue a safe local mutation while offline (TASK-OFFLINE-006)
      await page.evaluate(async () => {
        // @ts-expect-error - Conflux preload bridge
        const wsRes = await window.conflux.workspace.getActive();
        // @ts-expect-error - Conflux preload bridge
        const recentRes = await window.conflux.workspace.listRecent({});
        const wsId =
          wsRes.ok && wsRes.data.workspace
            ? wsRes.data.workspace.workspaceId
            : recentRes.ok && recentRes.data.workspaces[0]
              ? recentRes.data.workspaces[0].workspaceId
              : "test-workspace";

        // @ts-expect-error - Conflux preload bridge
        const res = await window.conflux.offline.queueMutation({
          workspaceId: wsId,
          entityType: "task",
          action: "task:create",
          payloadJson: JSON.stringify({ title: "Offline task created during flight", priority: "high" }),
        });
        if (!res.ok) throw new Error(res.error.message);
      });

      // 6. Re-open modal via indicator
      await indicator.click();
      await expect(modal).toBeVisible();

      // 7. Inspect Screen 29 Pending Changes tab
      const pendingTab = page.locator('[data-testid="tab-pending"]');
      await pendingTab.click();

      const pendingList = page.locator('[data-testid="pending-mutations-list"]');
      await expect(pendingList).toContainText("task:create");
      await expect(pendingList).toContainText("task");

      // 8. Inspect Security & Policy TTL tab (TASK-OFFLINE-008)
      const policyTab = page.locator('[data-testid="tab-policy"]');
      await policyTab.click();

      await expect(page.getByText("Offline security & policy expiry")).toBeVisible();
      await expect(page.getByText("Valid and active", { exact: true })).toBeVisible();
      await expect(page.locator("text=OFFLINE_ONLY")).toBeVisible();

      // 9. Trigger sync reconciliation (TASK-OFFLINE-007)
      await pendingTab.click();
      const syncNowBtn = page.locator('[data-testid="btn-sync-now"]');
      await syncNowBtn.click();

      const successMsg = page.locator('[data-testid="offline-success-msg"]');
      await expect(successMsg).toBeVisible({ timeout: 5000 });
      await expect(successMsg).toContainText("Successfully synchronized");

      // 10. Restore connectivity in Network Simulator tab
      await simulatorTab.click();
      const restoreOnlineBtn = page.locator('[data-testid="btn-sim-online"]');
      await restoreOnlineBtn.click();

      // 11. Close modal
      await closeBtn.click();
      await expect(modal).not.toBeVisible();

      // 12. Open via Command Palette (offline.viewStatus)
      await openCommandPalette(page);

      const quickOpenModal = page.locator("#quick-open-modal");
      await expect(quickOpenModal).toBeVisible();

      const paletteInput = page.locator("#quick-open-input");
      await expect(paletteInput).toBeVisible();
      await paletteInput.focus();
      await paletteInput.fill(">Offline");

      const offlineOption = page.locator("[data-testid='command-offline.viewStatus']");
      await expect(offlineOption).toBeVisible({ timeout: 5000 });
      await offlineOption.click();

      // Modal should reopen
      await expect(modal).toBeVisible();
      await closeBtn.click();
      await expect(modal).not.toBeVisible();
    } finally {
      await close();
    }
  });
});
