import { test, expect } from "@playwright/test";
import { openCommandPalette } from "./helpers/palette";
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

test.describe("Policy Engine & Scoped Permissions Manager (Sections 42 & 43)", () => {
  test("opens Permissions Manager modal from Agent panel and Command Palette", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "policy-test", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // 1. Open from Agent panel
    await window.getByTestId("sidebar-tab-agents").click();
    await expect(window.locator("#agent-panel")).toBeVisible();

    const permBtn = window.locator("#agent-permissions-btn");
    await expect(permBtn).toBeVisible();
    await permBtn.click();

    const modal = window.locator("#permissions-manager-modal");
    await expect(modal).toBeVisible();
    await expect(window.locator("#permissions-modal-title")).toContainText("Policy & Permissions Manager");

    // Empty state on permissions tab
    await expect(modal).toContainText("No active persistent permissions.");

    // Switch to Approvals audit trail tab
    const auditTab = window.locator("#tab-audit");
    await auditTab.click();
    await expect(modal).toContainText("No approval audit history recorded yet.");

    // Close modal
    await window.locator("#permissions-modal-close-btn").click();
    await expect(modal).not.toBeVisible();

    // 2. Open from Command Palette
    await openCommandPalette(window);

    const quickOpenInput = window.locator("#quick-open-input");
    await expect(quickOpenInput).toBeVisible();
    await quickOpenInput.fill(">Manage Permissions");

    const cmdItem = window.locator("[data-testid='command-policy.managePermissions']");
    await expect(cmdItem).toBeVisible({ timeout: 5000 });
    await cmdItem.click();

    await expect(modal).toBeVisible();
    await window.locator("#permissions-modal-close-btn").click();
    await expect(modal).not.toBeVisible();

    await close();
  });

  test("enforces project policy, displays risk badge and parameter fingerprint, and persists scoped permission upon approval", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    // Configure project policy in .conflux/policy.json requiring approval for write_file
    const confluxDir = join(projectDir, ".conflux");
    await mkdir(confluxDir, { recursive: true });
    await writeFile(
      join(confluxDir, "policy.json"),
      JSON.stringify(
        {
          version: "1.0.0",
          updatedAt: Date.now(),
          rules: [
            {
              ruleId: "policy-require-approval-for-write",
              name: "Require approval for file writes",
              scope: "project",
              toolPattern: "write_file",
              effect: "ASK_USER",
              riskClass: "high",
            },
          ],
        },
        null,
        2,
      ),
    );

    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "policy-enforce", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // Switch to Agent panel
    await window.getByTestId("sidebar-tab-agents").click();
    await expect(window.locator("#agent-panel")).toBeVisible();

    // Start a task that triggers write_file
    await window.locator("#agent-task-title").fill("Create audited-output.txt");
    await window.locator("#agent-start-btn").click();

    // Wait for the human approval card to appear
    const approvalCard = window.locator("#agent-approval-card");
    await expect(approvalCard).toBeVisible({ timeout: 15000 });

    // Verify Risk Badge displays HIGH RISK
    const riskBadge = window.locator("#approval-risk-badge");
    await expect(riskBadge).toBeVisible();
    await expect(riskBadge).toContainText(/high risk/i);

    // Verify Parameter Hash Fingerprint is rendered
    const paramHash = window.locator("#approval-param-hash");
    await expect(paramHash).toBeVisible();
    await expect(paramHash).toContainText("Fingerprint:");

    // Check "Remember this decision"
    const rememberCheckbox = window.locator("#approval-remember-checkbox");
    await expect(rememberCheckbox).toBeVisible();
    await rememberCheckbox.check();

    // Approve the tool call
    const approveBtn = window.locator("#agent-approve-btn");
    await approveBtn.click();

    // Approval card should disappear once processed
    await expect(approvalCard).not.toBeVisible({ timeout: 10000 });

    // Open Permissions Manager to verify permission was granted
    await window.locator("#agent-permissions-btn").click();
    const modal = window.locator("#permissions-manager-modal");
    await expect(modal).toBeVisible();

    // The persistent permission should now be listed
    await expect(modal).toContainText("write_file");
    await expect(modal).toContainText("Pattern: *");

    // Check the Audit Trail tab
    await window.locator("#tab-audit").click();
    await expect(modal).toContainText("write_file");
    await expect(modal).toContainText("Approved");

    // Revoke the permission
    await window.locator("#tab-permissions").click();
    const revokeBtn = window.locator(".revoke-perm-btn").first();
    await expect(revokeBtn).toBeVisible();
    await revokeBtn.click();

    // Permission is revoked and list returns to empty state
    await expect(modal).toContainText("No active persistent permissions.", { timeout: 5000 });

    await window.locator("#permissions-modal-close-btn").click();
    await expect(modal).not.toBeVisible();

    await close();
  });
});
