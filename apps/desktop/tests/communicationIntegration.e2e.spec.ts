/**
 * E2E spec for Communication Integrations (Section 54, TASK-COMMS-001 through TASK-COMMS-005).
 * Tests:
 * 1. Connecting an external communication channel (Slack mock).
 * 2. Testing webhook delivery and Block Kit payload validation.
 * 3. Simulating approval notifications (TASK-COMMS-003).
 * 4. Inspecting dispatch history and audit logs.
 * 5. Navigating to Communication panel via Command Palette.
 * 6. Deleting the channel.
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

test.describe("Communication Integrations (Section 54, TASK-COMMS-001..005)", () => {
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
        let parsedBody: unknown = data;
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

        if (req.url?.includes("/webhook/slack")) {
          res.end("ok");
          return;
        }

        if (req.url?.includes("/webhook/teams")) {
          res.end("1");
          return;
        }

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

  test("connects Slack webhook, sends ping test, dispatches approval notification, verifies logs, and uses palette", async () => {
    test.setTimeout(60000);
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    // 1. Initialize local Git repo
    await execFileAsync("git", ["init"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.name", "Comms Tester"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.email", "comms-tester@conflux.dev"], { cwd: projectDir });

    await writeFile(join(projectDir, "README.md"), "# Comms Test Project\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: projectDir });
    await execFileAsync("git", ["commit", "-m", "chore: init"], { cwd: projectDir });

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "comms-workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // 2. Open Communication sidebar tab
    await openSidebarView(window, "integrations");
    const commsTab = window.getByTestId("sidebar-tab-communication");
    await expect(commsTab).toBeVisible();
    await commsTab.click();

    const commsPanel = window.getByTestId("communication-panel");
    await expect(commsPanel).toBeVisible();

    // 3. Open Add Channel Modal
    const addBtn = window.getByTestId("btn-open-add-channel");
    await expect(addBtn).toBeVisible();
    await addBtn.click();

    const addModal = window.getByTestId("add-channel-modal");
    await expect(addModal).toBeVisible();

    // 4. Fill Channel form (Slack)
    const nameInput = window.getByTestId("input-channel-name");
    await nameInput.fill("Engineering Slack");

    const urlInput = window.getByTestId("input-channel-url");
    const slackWebhookUrl = `http://127.0.0.1:${serverPort}/webhook/slack`;
    await urlInput.fill(slackWebhookUrl);

    // Verify event checkboxes (approval_required, verification_failed, agent_completed)
    const approvalCheckbox = window.getByTestId("checkbox-event-approval_required");
    await expect(approvalCheckbox).toBeChecked();

    const submitBtn = window.getByTestId("btn-submit-add-channel");
    await submitBtn.click();

    // Modal closes and success banner appears
    await expect(addModal).not.toBeVisible();
    const successBanner = window.getByTestId("comms-success-banner");
    await expect(successBanner).toBeVisible();
    await expect(successBanner).toContainText("Engineering Slack");

    // 5. Verify Channel Card
    const channelCard = window.locator("[data-testid^='comm-channel-']").first();
    await expect(channelCard).toBeVisible();
    await expect(channelCard).toContainText("Engineering Slack");
    await expect(channelCard).toContainText(/slack/i);
    await expect(channelCard).toContainText(/active/i);

    // 6. Test Channel Connection (Ping Test)
    receivedRequests.length = 0;
    const pingTestBtn = window.locator("[data-testid^='btn-test-channel-']").first();
    await expect(pingTestBtn).toBeVisible();
    await pingTestBtn.click();

    // Wait for ping request on mock server
    await expect.poll(() => receivedRequests.length).toBeGreaterThanOrEqual(1);
    const pingReq = receivedRequests[0]!;
    expect(pingReq.url).toContain("/webhook/slack");
    expect(JSON.stringify(pingReq.body)).toContain("Conflux Slack Connection Test");

    // 7. Manual Quick Simulation (Approval Required - TASK-COMMS-003)
    receivedRequests.length = 0;
    const testApprovalBtn = window.getByTestId("btn-manual-test-approval");
    await expect(testApprovalBtn).toBeVisible();
    await testApprovalBtn.click();

    // Wait for approval notification POST on mock server
    await expect.poll(() => receivedRequests.length).toBeGreaterThanOrEqual(1);
    const approvalReq = receivedRequests[0]!;
    expect(approvalReq.url).toContain("/webhook/slack");
    expect(JSON.stringify(approvalReq.body)).toContain("Manual Test Dispatch: approval_required");
    expect(JSON.stringify(approvalReq.body)).toContain("APPROVAL REQUIRED");

    // 8. Inspect Dispatch History Subtab
    const dispatchesTab = window.getByTestId("comms-tab-dispatches");
    await dispatchesTab.click();

    const dispatchCard = window.locator("[data-testid^='comm-dispatch-']").first();
    await expect(dispatchCard).toBeVisible();
    await expect(dispatchCard).toContainText(/delivered/i);
    await expect(dispatchCard).toContainText("approval_required");

    // 9. Verify Command Palette integration: switch to Files then open via palette
    const filesTab = window.getByTestId("sidebar-tab-files");
    await filesTab.click();
    await expect(commsPanel).not.toBeVisible();

    await openCommandPalette(window);

    const modal = window.locator("#quick-open-modal");
    await expect(modal).toBeVisible();

    const input = window.locator("#quick-open-input");
    await expect(input).toBeVisible();
    await input.focus();
    await expect(input).toBeFocused();

    await input.fill(">Notifications Channels");
    const commsCommand = window.locator("[data-testid='command-view.showCommunication']");
    await expect(commsCommand).toBeVisible({ timeout: 5000 });
    await commsCommand.click();

    await expect(modal).not.toBeVisible();
    await expect(commsPanel).toBeVisible();
    await expect(commsTab).toHaveAttribute("aria-selected", "true");

    // 10. Delete Channel
    const channelsTab = window.getByTestId("comms-tab-channels");
    await channelsTab.click();

    const deleteBtn = window.locator("[data-testid^='btn-delete-channel-']").first();
    await expect(deleteBtn).toBeVisible();
    await deleteBtn.click();

    await expect(channelCard).not.toBeVisible();
    await expect(commsPanel).toContainText("No communication channels configured");

    await close();
  });
});
