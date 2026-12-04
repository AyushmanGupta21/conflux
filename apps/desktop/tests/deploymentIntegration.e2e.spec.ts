/**
 * E2E spec for Deployment Integrations (Section 55, TASK-DEPLOY-001 through TASK-DEPLOY-009).
 * Tests:
 * 1. Connecting a deployment provider account (Vercel mock).
 * 2. Testing provider connection.
 * 3. Triggering preview deployment with ephemeral preview URL (TASK-DEPLOY-007).
 * 4. Triggering production deployment and enforcing production approval gate (TASK-DEPLOY-008).
 * 5. Approving production deployment and verifying alias / production URL (TASK-DEPLOY-008).
 * 6. Executing rollback to previous deployment (TASK-DEPLOY-009).
 * 7. Inspecting tamper-evident audit logs (TASK-DEPLOY-009).
 * 8. Navigating via Command Palette (view.showDeployment).
 * 9. Disconnecting account.
 */

import { test, expect } from "@playwright/test";
import { openCommandPalette } from "./helpers/palette";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { openSidebarView } from "./helpers/settingsMenu";

const execFileAsync = promisify(execFile);

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("Deployment Integrations (Section 55, TASK-DEPLOY-001..009)", () => {
  let mockServer: http.Server;
  let serverPort: number;
  const receivedRequests: Array<{ url: string; method: string; body: unknown }> = [];

  test.beforeAll(async () => {
    mockServer = http.createServer((req, res) => {
      let data = "";
      req.on("data", (chunk) => {
        data += chunk;
      });

      req.on("end", () => {
        let parsedBody: any = data;
        try {
          parsedBody = JSON.parse(data);
        } catch {
          // keep as string
        }

        receivedRequests.push({
          url: req.url || "",
          method: req.method || "",
          body: parsedBody,
        });

        res.setHeader("Content-Type", "application/json");
        res.statusCode = 200;

        // Vercel Project Info (testConnection)
        if (req.url?.includes("/v9/projects/test-vercel-proj") && req.method === "GET") {
          res.end(JSON.stringify({ id: "prj_test_123", name: "test-vercel-proj" }));
          return;
        }

        // Vercel Rollback
        if (req.url?.includes("/rollback/") && req.method === "POST") {
          res.end(
            JSON.stringify({
              id: "dpl_rollback_001",
              readyState: "READY",
              url: "team-vercel-rollback.vercel.app",
              alias: ["my-app.vercel.app"],
            }),
          );
          return;
        }

        // Vercel Deployments (POST)
        if (req.url?.includes("/v13/deployments") && req.method === "POST") {
          if (parsedBody?.target === "production") {
            res.end(
              JSON.stringify({
                id: "dpl_prod_001",
                readyState: "READY",
                url: "team-vercel-prod.vercel.app",
                alias: ["my-app.vercel.app"],
                target: "production",
              }),
            );
            return;
          }

          // Preview deploy
          res.end(
            JSON.stringify({
              id: "dpl_prev_001",
              readyState: "READY",
              url: "team-vercel-feature-deploy-preview.vercel.app",
              target: "preview",
            }),
          );
          return;
        }

        // Default response
        res.end(JSON.stringify({ success: true }));
      });
    });

    await new Promise<void>((resolve) => {
      mockServer.listen(0, "127.0.0.1", () => {
        const address = mockServer.address() as AddressInfo;
        serverPort = address.port;
        resolve();
      });
    });
  });

  test.afterAll(async () => {
    await new Promise<void>((resolve) => {
      mockServer.close(() => resolve());
    });
  });

  test("connects provider, tests connection, deploys preview, triggers production gate, approves, rolls back, verifies audits and palette", async () => {
    test.setTimeout(60000);
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    // 1. Initialize local Git repo
    await execFileAsync("git", ["init"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.name", "Deploy Tester"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.email", "deploy-tester@conflux.dev"], { cwd: projectDir });

    await writeFile(join(projectDir, "README.md"), "# Deployment Test Project\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: projectDir });
    await execFileAsync("git", ["commit", "-m", "chore: init"], { cwd: projectDir });

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "deploy-workspace",
      gitRoot: projectDir,
    });

    // Launch app pointing mock URL to our mock server
    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_DEPLOYMENT_MOCK_URL: `http://127.0.0.1:${serverPort}`,
    });
    const window = await app.firstWindow();

    // 2. Open Deploy sidebar tab
    await openSidebarView(window, "integrations");
    const deployTab = window.getByTestId("sidebar-tab-deployment");
    await expect(deployTab).toBeVisible();
    await deployTab.click();

    // 3. Connect Provider Account
    const connectBtn = window.locator("#deploy-connect-btn");
    await expect(connectBtn).toBeVisible();
    await connectBtn.click();

    const providerSelect = window.locator("#connect-provider-select");
    await expect(providerSelect).toBeVisible();
    await providerSelect.selectOption("vercel");

    const nameInput = window.locator("#connect-name-input");
    await nameInput.fill("Team Vercel");

    const projectInput = window.locator("#connect-project-input");
    await projectInput.fill("test-vercel-proj");

    const tokenInput = window.locator("#connect-token-input");
    await tokenInput.fill("mock-vercel-token");

    const submitConnectBtn = window.locator("#connect-submit-btn");
    await submitConnectBtn.click();

    // Switch to Connections tab to view connection card
    const connsTab = window.locator("#deploy-tab-connections");
    await connsTab.click();

    // Verify connection card appears
    const connCard = window.locator("[data-testid^='connection-card-']").first();
    await expect(connCard).toBeVisible();
    await expect(connCard).toContainText("Team Vercel");
    await expect(connCard).toContainText("Connected");

    // 4. Test Connection
    const testConnBtn = window.locator("[id^='test-conn-btn-']").first();
    await expect(testConnBtn).toBeVisible();
    await testConnBtn.click();
    await expect(connCard).toContainText("✓ Connection active");

    // 5. Trigger Preview Deployment (TASK-DEPLOY-007)
    const deploymentsTab = window.locator("#deploy-tab-deployments");
    await deploymentsTab.click();

    const triggerBtn = window.locator("#deploy-trigger-btn");
    await expect(triggerBtn).toBeVisible();
    await triggerBtn.click();

    const envSelect = window.locator("#deploy-env-select");
    await envSelect.selectOption("preview");

    const branchInput = window.locator("#deploy-branch-input");
    await branchInput.fill("feature/deploy-preview");

    const submitDeployBtn = window.locator("#deploy-submit-btn");
    await submitDeployBtn.click();

    // Verify preview deployment card
    const previewCard = window.locator("[data-testid^='deployment-card-']").first();
    await expect(previewCard).toBeVisible();
    await expect(previewCard).toContainText("Preview");
    await expect(previewCard).toContainText("Ready");
    await expect(previewCard).toContainText("team-vercel-feature-deploy-preview.vercel.app");
    // Ensure no approval gate banner on preview
    await expect(previewCard).not.toContainText("Production Approval Gate Active");

    // 6. Trigger Production Deployment (TASK-DEPLOY-008)
    await triggerBtn.click();
    await envSelect.selectOption("production");
    await branchInput.fill("main");
    await submitDeployBtn.click();

    // Verify production deployment card enters QUEUED state and shows approval gate
    const prodCard = window.locator("[data-testid^='deployment-card-']").first();
    await expect(prodCard).toBeVisible();
    await expect(prodCard).toContainText("Production");
    await expect(prodCard).toContainText("Queued");
    await expect(prodCard).toContainText("Production Approval Gate Active");

    const approveBtn = window.locator("[id^='approve-btn-']").first();
    await expect(approveBtn).toBeVisible();

    // 7. Approve Production Deployment (TASK-DEPLOY-008)
    await approveBtn.click();

    const approverNameInput = window.locator("#approver-name-input");
    await expect(approverNameInput).toBeVisible();
    await approverNameInput.fill("LeadEngineer");

    const notesInput = window.locator("#approver-notes-input");
    await notesInput.fill("All automated verification checks passed.");

    const confirmApprovalBtn = window.locator("#confirm-approval-btn");
    await confirmApprovalBtn.click();

    // Verify card updates to READY with production URL and approval credit
    await expect(prodCard).toContainText("Ready");
    await expect(prodCard).toContainText("Production URL: https://my-app.vercel.app");
    await expect(prodCard).toContainText("Approved by LeadEngineer");

    // 8. Execute Rollback (TASK-DEPLOY-009)
    const rollbackBtn = window.locator("[id^='rollback-btn-']").first();
    await expect(rollbackBtn).toBeVisible();
    await rollbackBtn.click();

    // Verify rollback deployment card appears
    const rollbackCard = window.locator("[data-testid^='deployment-card-']").first();
    await expect(rollbackCard).toBeVisible();
    await expect(rollbackCard).toContainText("Rollback");
    await expect(rollbackCard).toContainText("Ready");
    await expect(rollbackCard).toContainText("my-app.vercel.app");

    // 9. Inspect Audit Log (TASK-DEPLOY-009)
    const auditsTab = window.locator("#deploy-tab-audits");
    await auditsTab.click();

    const auditLogs = window.locator("[data-testid^='audit-log-']");
    await expect(auditLogs.first()).toBeVisible();
    const allAuditsText = await auditLogs.allInnerTexts();
    const combinedAudits = allAuditsText.join("\n");
    expect(combinedAudits).toContain("Requested");
    expect(combinedAudits).toContain("Deployed");
    expect(combinedAudits).toContain("Approved");
    expect(combinedAudits).toContain("Rollback");

    // 10. Verify Command Palette Navigation
    const filesTab = window.getByTestId("sidebar-tab-files");
    await filesTab.click();
    await expect(filesTab).toHaveAttribute("aria-selected", "true");

    await openCommandPalette(window);

    const modal = window.locator("#quick-open-modal");
    await expect(modal).toBeVisible();

    const input = window.locator("#quick-open-input");
    await expect(input).toBeVisible();
    await input.focus();
    await input.fill(">Deploy");

    const deployCommand = window.locator("[data-testid='command-view.showDeployment']");
    await expect(deployCommand).toBeVisible({ timeout: 5000 });
    await deployCommand.click();

    await expect(modal).not.toBeVisible();
    await expect(deployTab).toHaveAttribute("aria-selected", "true");

    // 11. Disconnect Provider Account
    await connsTab.click();

    const disconnectBtn = window.locator("[id^='disconnect-btn-']").first();
    await expect(disconnectBtn).toBeVisible();
    await disconnectBtn.click();

    await expect(connCard).not.toBeVisible();
    await expect(window.locator("text=No Deployment Providers Connected")).toBeVisible();

    await close();
  });
});
