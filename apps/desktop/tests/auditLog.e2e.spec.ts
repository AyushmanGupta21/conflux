/**
 * Playwright E2E Integration Suite for Section 64: AUDIT — P1
 * (TASK-AUDIT-001..TASK-AUDIT-009).
 *
 * Tests:
 * 1. Open Audit Trail Explorer via top bar button (#audit-trail-btn) and sidebar tab.
 * 2. Verify tamper-evident log records across all 8 security categories:
 *    - auth (TASK-AUDIT-002)
 *    - policy (TASK-AUDIT-003)
 *    - approval (TASK-AUDIT-004)
 *    - tool (TASK-AUDIT-005)
 *    - git (TASK-AUDIT-006)
 *    - deployment (TASK-AUDIT-007)
 *    - secret (TASK-AUDIT-008)
 *    - agent (TASK-AUDIT-009)
 * 3. Filter by category, status, and free-text search.
 * 4. Inspect event record details in drawer (SHA-256 hash chaining, prevHash, redacted metadata).
 * 5. Verify cryptographic SHA-256 hash chain integrity (TASK-AUDIT-001).
 * 6. Export audit events in JSON and CSV formats.
 * 7. Invoke Audit Trail Explorer from Command Palette (audit.showLog).
 */

import { test, expect } from "@playwright/test";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { seedAuditEventsInDb } from "./helpers/seedAuditEvents";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { openFromSettingsMenu } from "./helpers/settingsMenu";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("Section 64: Tamper-Evident Audit Logging (TASK-AUDIT-001..009)", () => {
  test("explores audit events, filters by category, inspects chain hashes, verifies integrity, and exports log", async () => {
    const projectDir = await createProjectDir();
    const userDataDir = await createTempUserDataDir();

    // 1. Seed workspace and audit records
    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "Audit Test Workspace",
      gitRoot: projectDir,
    });
    await seedAuditEventsInDb(userDataDir);

    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_ENV: "test",
    });
    const page = await app.firstWindow();

    try {
      await page.waitForLoadState("domcontentloaded");

      // 2. Open Audit Trail Explorer via top bar button
      await openFromSettingsMenu(page, "#audit-trail-btn");

      // Verify AuditLogPanel renders
      const auditPanel = page.locator('[data-testid="audit-log-panel"]');
      await expect(auditPanel).toBeVisible();
      await expect(auditPanel).toContainText("Audit Trail Explorer");

      // 3. Verify event records table and category pills
      const eventsList = page.locator('[data-testid="audit-events-list"]');
      await expect(eventsList).toBeVisible();

      const tableRows = page.locator('[data-testid^="audit-event-row-"]');
      await expect(tableRows).toHaveCount(8);

      // 4. Test category filtering: filter by "git"
      const gitCatBtn = page.locator('[data-testid="audit-filter-cat-git"]');
      await expect(gitCatBtn).toBeVisible();
      await gitCatBtn.click();

      // Git event row should be displayed
      await expect(tableRows).toHaveCount(1);
      await expect(eventsList).toContainText("git.push_succeeded");

      // Reset filter back to "All"
      const allCatBtn = page.locator('[data-testid="audit-filter-cat-all"]');
      await allCatBtn.click();
      await expect(tableRows).toHaveCount(8);

      // 5. Test search filter
      const searchInput = page.locator('[data-testid="audit-search-input"]');
      const searchBtn = page.locator('[data-testid="audit-search-btn"]');
      await searchInput.fill("AWS_PROD");
      await searchBtn.click();

      await expect(tableRows).toHaveCount(1);
      await expect(eventsList).toContainText("secret.credential_stored");

      // Clear search
      await searchInput.fill("");
      await searchBtn.click();
      await expect(tableRows).toHaveCount(8);

      // 6. Test Event Details Drawer
      const firstRow = tableRows.first();
      await firstRow.click();

      const detailDrawer = page.locator('[data-testid="audit-event-detail-drawer"]');
      await expect(detailDrawer).toBeVisible();
      await expect(detailDrawer).toContainText("Event Record Details");
      await expect(detailDrawer).toContainText("Cryptographic Chaining");
      await expect(detailDrawer).toContainText("Sanitized Metadata");

      // Close drawer
      const closeDrawerBtn = page.locator('[data-testid="audit-close-detail-btn"]');
      await closeDrawerBtn.click();
      await expect(detailDrawer).not.toBeVisible();

      // 7. Test Cryptographic Hash Chain Verification (TASK-AUDIT-001)
      const verifyBtn = page.locator('[data-testid="audit-verify-chain-btn"]');
      await expect(verifyBtn).toBeVisible();
      await verifyBtn.click();

      const verificationBanner = page.locator('[data-testid="audit-verification-banner"]');
      await expect(verificationBanner).toBeVisible({ timeout: 5000 });
      await expect(verificationBanner).toContainText("Cryptographic Chain Verified");
      await expect(verificationBanner).toContainText("intact with unbroken SHA-256 links");

      // 8. Test Export JSON and CSV
      const exportJsonBtn = page.locator('[data-testid="audit-export-json-btn"]');
      await expect(exportJsonBtn).toBeVisible();
      await exportJsonBtn.click();

      const exportCsvBtn = page.locator('[data-testid="audit-export-csv-btn"]');
      await expect(exportCsvBtn).toBeVisible();
      await exportCsvBtn.click();

      // 9. Test Command Palette Invocation (audit.showLog)
      // Switch back to Files tab first
      const filesTab = page.locator('[data-testid="sidebar-tab-files"]');
      await filesTab.click();
      await expect(auditPanel).not.toBeVisible();

      // Open Command Palette
      await page.keyboard.press("Control+Shift+P");
      const quickOpenInput = page.locator("#quick-open-input");
      await expect(quickOpenInput).toBeVisible({ timeout: 5000 });
      await quickOpenInput.fill(">Show Audit Trail");

      const auditCommand = page.locator('[data-testid="command-audit.showLog"]');
      await expect(auditCommand).toBeVisible({ timeout: 5000 });
      await auditCommand.click();

      // Verify AuditLogPanel is back open
      await expect(auditPanel).toBeVisible();
    } finally {
      await close();
    }
  });
});
