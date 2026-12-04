/**
 * Playwright E2E Integration Suite for Section 63: SECURITY TESTING — P0
 * (TASK-SEC-TEST-001..TASK-SEC-TEST-010).
 *
 * Tests:
 * 1. Open Local Security Governance modal via toolbar button (#security-governance-btn).
 * 2. Navigate to "Security Audit Suite" tab (tab-audit).
 * 3. Trigger in-app comprehensive security audit execution (run-audit-suite-btn).
 * 4. Verify in-process automated validation across all 10 architectural security vectors:
 *    - TASK-SEC-TEST-001: Electron Hardening
 *    - TASK-SEC-TEST-002: IPC Abuse Defense
 *    - TASK-SEC-TEST-003: Path Traversal Suite
 *    - TASK-SEC-TEST-004: Symlink & Junction Escape Suite
 *    - TASK-SEC-TEST-005: Command Injection Suite
 *    - TASK-SEC-TEST-006: SSRF Suite
 *    - TASK-SEC-TEST-007: Cross-Tenant Suite
 *    - TASK-SEC-TEST-008: Prompt Injection Suite
 *    - TASK-SEC-TEST-009: Secret Exfiltration Suite
 *    - TASK-SEC-TEST-010: MCP Abuse Suite
 * 5. Verify overallStatus badge shows "PASSED".
 * 6. Invoke audit suite directly from Command Palette (security.runAuditSuite).
 */

import { test, expect } from "@playwright/test";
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

test.describe("Security Testing & Adversarial Audit Suite (Section 63, TASK-SEC-TEST-001..010)", () => {
  test("executes all 10 architectural security vector checks with UI report and command palette trigger", async () => {
    const projectDir = await createProjectDir();
    const userDataDir = await createTempUserDataDir();

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "Security Testing E2E Workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_ENV: "test",
      // Audit the shipped SSRF policy: no debug-build loopback allowance for mock servers.
      CONFLUX_E2E_ALLOW_LOOPBACK: "0",
    });
    const page = await app.firstWindow();

    try {
      await page.waitForLoadState("domcontentloaded");

      // 1. Open Security Governance Modal via top bar button
      await openFromSettingsMenu(page, "#security-governance-btn");

      const modal = page.locator('[data-testid="security-governance-modal"]');
      await expect(modal).toBeVisible();

      // 2. Select the 5th tab: Security Audit Suite
      const auditTab = page.locator('[data-testid="tab-audit"]');
      await expect(auditTab).toBeVisible();
      await auditTab.click();

      // 3. Verify audit tab header and run button
      const runAuditBtn = page.locator('[data-testid="run-audit-suite-btn"]');
      await expect(runAuditBtn).toBeVisible();
      await runAuditBtn.click();

      // 4. Wait for audit completion and verify overall status
      const overallStatus = page.locator('[data-testid="audit-overall-status"]');
      await expect(overallStatus).toBeVisible({ timeout: 15000 });
      await expect(overallStatus).toHaveText(/passed/i);

      // 5. Verify each of the 10 vectors is listed and passed
      const expectedVectors = [
        "TASK-SEC-TEST-001",
        "TASK-SEC-TEST-002",
        "TASK-SEC-TEST-003",
        "TASK-SEC-TEST-004",
        "TASK-SEC-TEST-005",
        "TASK-SEC-TEST-006",
        "TASK-SEC-TEST-007",
        "TASK-SEC-TEST-008",
        "TASK-SEC-TEST-009",
        "TASK-SEC-TEST-010",
      ];

      const vectorsList = page.locator('[data-testid="audit-vectors-list"]');
      await expect(vectorsList).toBeVisible();

      for (const vectorId of expectedVectors) {
        const item = page.locator(`[data-testid="audit-vector-item-${vectorId}"]`);
        await expect(item).toBeVisible();
        const statusBadge = page.locator(`[data-testid="audit-vector-status-${vectorId}"]`);
        await expect(statusBadge).toHaveText(/passed/i);
      }

      // 6. Close modal
      const closeBtn = page.locator('[data-testid="security-modal-close-btn"]');
      await closeBtn.click();
      await expect(modal).not.toBeVisible();

      // 7. Invoke security audit from Command Palette
      await page.keyboard.press("Control+Shift+P");
      const quickOpenInput = page.locator("#quick-open-input");
      await expect(quickOpenInput).toBeVisible({ timeout: 5000 });
      await quickOpenInput.fill(">Run Security Audit");

      const auditCommand = page.locator('[data-testid="command-security.runAuditSuite"]');
      await expect(auditCommand).toBeVisible({ timeout: 5000 });
      await auditCommand.click();

      // Verify modal reopens in audit tab and overall status badge is visible
      await expect(modal).toBeVisible();
      await expect(overallStatus).toBeVisible();
      await expect(overallStatus).toHaveText(/passed/i);
    } finally {
      await close();
    }
  });
});
