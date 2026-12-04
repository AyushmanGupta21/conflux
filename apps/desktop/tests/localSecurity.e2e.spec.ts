/**
 * Playwright E2E Integration Suite for Section 62: LOCAL SECURITY — P0
 * (TASK-SEC-020..TASK-SEC-027).
 *
 * Tests:
 * 1. Open Local Security Governance modal via toolbar button (#security-governance-btn).
 * 2. Store secure credentials using OS safeStorage / fallback abstraction (TASK-SEC-020).
 * 3. Verify zero leakage of secret values into UI lists or renderer models.
 * 4. Scan snippet for secrets and verify regex detection & preview redaction (TASK-SEC-022, TASK-SEC-023).
 * 5. Verify process environment filter scrubbing cloud tokens and execution hijacks (TASK-SEC-021).
 * 6. Update privacy settings (clipboard guard, notification privacy, crash dump retention) (TASK-SEC-024..026).
 * 7. Open modal via Command Palette (security.viewGovernance).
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

test.describe("Local Security Governance (Section 62, TASK-SEC-020..027)", () => {
  test("manages credentials, scans/redacts secrets, inspects env filter, and configures privacy guards", async () => {
    const projectDir = await createProjectDir();
    const userDataDir = await createTempUserDataDir();

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "Local Security Test Workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_ENV: "test",
    });
    const page = await app.firstWindow();

    try {
      await page.waitForLoadState("domcontentloaded");

      // 1. Verify security toolbar button is visible and open modal
      await openFromSettingsMenu(page, "#security-governance-btn");

      const modal = page.locator('[data-testid="security-governance-modal"]');
      await expect(modal).toBeVisible();
      await expect(modal).toContainText("Local Security & Privacy Governance");

      // 2. Tab 1: Store a credential (TASK-SEC-020)
      const keyInput = page.locator('[data-testid="credential-key-input"]');
      const valInput = page.locator('[data-testid="credential-value-input"]');
      const saveBtn = page.locator('[data-testid="save-credential-btn"]');

      await keyInput.fill("provider.anthropic.apiKey");
      await valInput.fill("sk-ant-testSecretToken12345678901234567890");
      await saveBtn.click();

      // Verify success message and item in list
      const successMsg = page.locator('[data-testid="security-success-msg"]');
      await expect(successMsg).toBeVisible();
      await expect(successMsg).toContainText('Credential "provider.anthropic.apiKey" saved securely');

      const credItem = page.locator('[data-testid="credential-item-provider.anthropic.apiKey"]');
      await expect(credItem).toBeVisible();
      // Ensure raw secret value is NEVER rendered in UI
      await expect(credItem).not.toContainText("sk-ant-testSecretToken");

      // 3. Tab 2: Secret Scanner (TASK-SEC-022, TASK-SEC-023)
      const tabScanner = page.locator('[data-testid="tab-scanner"]');
      await tabScanner.click();

      const scannerInput = page.locator('[data-testid="secret-scanner-input"]');
      await scannerInput.fill("Connect using AWS key AKIAIOSFODNN7EXAMPLE and token ghp_1234567890abcdef1234567890abcdef1234 now");

      const scanBtn = page.locator('[data-testid="scan-secrets-btn"]');
      await scanBtn.click();

      const matchesList = page.locator('[data-testid="scan-matches-list"]');
      await expect(matchesList).toBeVisible();
      await expect(matchesList).toContainText("aws_access_key");
      await expect(matchesList).toContainText("github_token");

      const redactedBox = page.locator('[data-testid="redacted-preview-box"]');
      await expect(redactedBox).toContainText("[REDACTED:AWS_ACCESS_KEY]");
      await expect(redactedBox).toContainText("[REDACTED:GITHUB_TOKEN]");

      // 4. Tab 3: Environment Filter (TASK-SEC-021)
      const tabEnvFilter = page.locator('[data-testid="tab-env-filter"]');
      await tabEnvFilter.click();

      const runEnvBtn = page.locator('[data-testid="run-env-filter-btn"]');
      await runEnvBtn.click();

      const filteredCount = page.locator('[data-testid="env-filtered-count"]');
      await expect(filteredCount).toBeVisible();
      await expect(filteredCount).toContainText("3");

      const removedKeys = page.locator('[data-testid="env-removed-keys"]');
      await expect(removedKeys).toContainText("AWS_SECRET_ACCESS_KEY");
      await expect(removedKeys).toContainText("GITHUB_TOKEN");
      await expect(removedKeys).toContainText("NODE_OPTIONS");

      // 5. Tab 4: Privacy & Protection (TASK-SEC-024..026)
      const tabPrivacy = page.locator('[data-testid="tab-privacy"]');
      await tabPrivacy.click();

      const retentionInput = page.locator('[data-testid="input-crash-retention-days"]');
      await retentionInput.fill("14");

      const savePrivacyBtn = page.locator('[data-testid="save-privacy-settings-btn"]');
      await savePrivacyBtn.click();

      await expect(successMsg).toContainText("Security settings updated successfully.");

      // 6. Close modal
      const closeBtn = page.locator('[data-testid="security-modal-close-btn"]');
      await closeBtn.click();
      await expect(modal).not.toBeVisible();

      // 7. Open via Command Palette (security.viewGovernance)
      await openCommandPalette(page);

      const quickOpenModal = page.locator("#quick-open-modal");
      await expect(quickOpenModal).toBeVisible();

      const paletteInput = page.locator("#quick-open-input");
      await expect(paletteInput).toBeVisible();
      await paletteInput.focus();
      await paletteInput.fill(">Manage Credentials");

      const commandOption = page.locator("[data-testid='command-security.viewGovernance']");
      await expect(commandOption).toBeVisible({ timeout: 5000 });
      await commandOption.click();

      // Verify modal re-opened
      await expect(modal).toBeVisible();
      await expect(modal).toContainText("Credentials Store");
    } finally {
      await close();
    }
  });
});
