/**
 * E2E spec for Observability Integrations (Section 53, TASK-OBS-001 through TASK-OBS-005).
 * Tests:
 * 1. Connecting an external observability provider (Sentry mock).
 * 2. Testing provider connection and credentials.
 * 3. Ingesting remote alerts and displaying normalized incidents list with severity and status pills.
 * 4. Opening incident detail modal, inspecting parsed stack traces and error metadata.
 * 5. Acknowledging the incident (live status update).
 * 6. Importing the incident into a Conflux task & feeding to Agent Context / Project Brain (TASK-OBS-005).
 * 7. Opening Observability panel via Command Palette.
 * 8. Disconnecting the account.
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

test.describe("Observability Integrations (Section 53, TASK-OBS-001..005)", () => {
  let mockServer: http.Server;
  let serverPort: number;

  test.beforeAll(async () => {
    mockServer = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");

      // Sentry project verification
      if (req.url?.includes("/api/0/projects/conflux-org/core-api/issues/")) {
        res.end(
          JSON.stringify([
            {
              id: "sentry-101",
              title: "Uncaught ReferenceError: config is not defined",
              culprit: "src/main/config.ts in loadConfig",
              level: "error",
              status: "unresolved",
              count: 18,
              firstSeen: "2026-09-08T10:00:00Z",
              lastSeen: "2026-09-08T11:45:00Z",
              permalink: `http://127.0.0.1:${serverPort}/sentry/issues/sentry-101`,
              metadata: {
                value: "config is not defined in loadConfig",
                environment: "production",
              },
              tags: [
                { key: "environment", value: "production" },
                { key: "service", value: "core-api" },
              ],
            },
          ]),
        );
        return;
      }

      if (req.url?.includes("/api/0/projects/conflux-org/core-api/")) {
        res.end(JSON.stringify({ id: "proj-101", name: "core-api" }));
        return;
      }

      // Sentry latest event (stack trace)
      if (req.url?.includes("/api/0/issues/sentry-101/events/latest/")) {
        res.end(
          JSON.stringify({
            entries: [
              {
                type: "exception",
                data: {
                  values: [
                    {
                      type: "ReferenceError",
                      value: "config is not defined",
                      stacktrace: {
                        frames: [
                          { function: "loadConfig", filename: "config.ts", lineNo: 55, colNo: 12 },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      // Sentry single issue
      if (req.url?.includes("/api/0/issues/sentry-101/")) {
        if (req.method === "PUT") {
          res.end(JSON.stringify({ status: "ignored" }));
          return;
        }
        res.end(
          JSON.stringify({
            id: "sentry-101",
            title: "Uncaught ReferenceError: config is not defined",
            culprit: "src/main/config.ts in loadConfig",
            level: "error",
            status: "unresolved",
            count: 18,
            firstSeen: "2026-09-08T10:00:00Z",
            lastSeen: "2026-09-08T11:45:00Z",
            permalink: `http://127.0.0.1:${serverPort}/sentry/issues/sentry-101`,
            metadata: {
              value: "config is not defined in loadConfig",
              environment: "production",
            },
            tags: [
              { key: "environment", value: "production" },
              { key: "service", value: "core-api" },
            ],
          }),
        );
        return;
      }

      res.end(JSON.stringify({}));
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

  test("connects Sentry, views alerts, inspects stack trace, acknowledges, converts to task, and uses palette", async () => {
    test.setTimeout(60000);
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    // 1. Initialize local Git repo
    await execFileAsync("git", ["init"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.name", "Obs Tester"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.email", "obs-tester@conflux.dev"], { cwd: projectDir });

    await writeFile(join(projectDir, "README.md"), "# Obs Test Project\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: projectDir });
    await execFileAsync("git", ["commit", "-m", "chore: init"], { cwd: projectDir });

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "obs-workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // 2. Open Observability sidebar tab
    await openSidebarView(window, "integrations");
    const obsTab = window.getByTestId("sidebar-tab-observability");
    await expect(obsTab).toBeVisible();
    await obsTab.click();

    const obsPanel = window.getByTestId("observability-panel");
    await expect(obsPanel).toBeVisible();

    // 3. Switch to Connected Accounts subtab
    const accountsTab = window.getByTestId("obs-tab-accounts");
    await expect(accountsTab).toBeVisible();
    await accountsTab.click();

    // 4. Open Connect Provider modal
    const connectBtn = window.getByTestId("btn-open-connect-obs");
    await expect(connectBtn).toBeVisible();
    await connectBtn.click();

    const connectModal = window.getByTestId("obs-connect-modal");
    await expect(connectModal).toBeVisible();

    // Fill connect modal
    const providerSelect = window.getByTestId("obs-connect-provider-select");
    await providerSelect.selectOption("sentry");

    const nameInput = window.getByTestId("obs-connect-name-input");
    await nameInput.fill("Prod Sentry");

    const tokenInput = window.getByTestId("obs-connect-token-input");
    await tokenInput.fill("sntry_mock_token_123");

    const urlInput = window.getByTestId("obs-connect-instance-url-input");
    await urlInput.fill(`http://127.0.0.1:${serverPort}`);

    const orgInput = window.getByTestId("obs-connect-org-input");
    await orgInput.fill("conflux-org");

    const projectInput = window.getByTestId("obs-connect-project-input");
    await projectInput.fill("core-api");

    const submitBtn = window.getByTestId("obs-connect-submit-btn");
    await submitBtn.click();

    // Modal closes and success banner appears
    await expect(connectModal).not.toBeVisible();
    const successBanner = window.getByTestId("obs-success-banner");
    await expect(successBanner).toBeVisible();
    await expect(successBanner).toContainText("Connected sentry account");

    // Account item appears
    const connItem = window.locator("[data-testid^='obs-conn-']").first();
    await expect(connItem).toBeVisible();
    await expect(connItem).toContainText("Prod Sentry");
    await expect(connItem).toContainText("connected");

    // 5. Test Connection
    const testConnBtn = window.locator("[data-testid^='btn-test-conn-']").first();
    await expect(testConnBtn).toBeVisible();
    await testConnBtn.click();

    const testResult = window.locator("[data-testid^='test-result-']").first();
    await expect(testResult).toBeVisible();
    await expect(testResult).toContainText("Connected to Sentry successfully");

    // 6. Switch to Incidents & Alerts subtab
    const incidentsTab = window.getByTestId("obs-tab-incidents");
    await incidentsTab.click();

    // Verify incident card appeared
    const incidentCard = window.locator("[data-testid^='obs-incident-']").first();
    await expect(incidentCard).toBeVisible();
    await expect(incidentCard).toContainText("Uncaught ReferenceError: config is not defined");
    await expect(incidentCard).toContainText(/sentry/i);
    await expect(incidentCard).toContainText("High");
    await expect(incidentCard).toContainText("Triggered");

    // 7. Open Incident Detail Modal & Inspect Stack Trace
    const inspectBtn = window.locator("[data-testid^='btn-view-incident-']").first();
    await expect(inspectBtn).toBeVisible();
    await inspectBtn.click();

    const detailModal = window.getByTestId("incident-detail-modal");
    await expect(detailModal).toBeVisible();
    await expect(detailModal).toContainText("Uncaught ReferenceError: config is not defined");

    const stackTrace = window.getByTestId("incident-stack-trace");
    await expect(stackTrace).toBeVisible();
    await expect(stackTrace).toContainText("ReferenceError: config is not defined");
    await expect(stackTrace).toContainText("at loadConfig (config.ts:55:12)");

    // 8. Acknowledge Incident
    const ackBtn = window.getByTestId("btn-ack-incident");
    await expect(ackBtn).toBeVisible();
    await ackBtn.click();

    const modalStatusBadge = window.getByTestId("modal-status-badge");
    await expect(modalStatusBadge).toContainText("Acknowledged");

    // 9. Import Incident as Task & Feed to Agent (TASK-OBS-005)
    const importTaskBtn = window.getByTestId("btn-import-to-task");
    await expect(importTaskBtn).toBeVisible();
    await importTaskBtn.click();

    const importedBadge = window.getByTestId("incident-imported-badge");
    await expect(importedBadge).toBeVisible();
    await expect(importedBadge).toContainText("✓ Imported as Task:");

    // Close detail modal
    const closeModalBtn = window.getByTestId("btn-close-incident-modal");
    await closeModalBtn.click();
    await expect(detailModal).not.toBeVisible();

    // 10. Verify Command Palette integration: switch away to Files then open via palette
    const filesTab = window.getByTestId("sidebar-tab-files");
    await filesTab.click();
    await expect(obsPanel).not.toBeVisible();

    await openCommandPalette(window);

    const modal = window.locator("#quick-open-modal");
    await expect(modal).toBeVisible();

    const input = window.locator("#quick-open-input");
    await expect(input).toBeVisible();
    await input.focus();
    await expect(input).toBeFocused();

    await input.fill(">Show Incidents");
    const obsCommand = window.locator("[data-testid='command-view.showObservability']");
    await expect(obsCommand).toBeVisible({ timeout: 5000 });
    await obsCommand.click();

    await expect(modal).not.toBeVisible();
    await expect(obsPanel).toBeVisible();
    await expect(obsTab).toHaveAttribute("aria-selected", "true");

    // 11. Disconnect Account
    await accountsTab.click();
    const disconnectBtn = window.locator("[data-testid^='btn-disconnect-']").first();
    await expect(disconnectBtn).toBeVisible();
    await disconnectBtn.click();

    await expect(successBanner).toBeVisible();
    await expect(successBanner).toContainText("Account disconnected successfully");

    await close();
  });
});
