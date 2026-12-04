/**
 * E2E spec for Issue Tracking (Section 51, TASK-INTEGRATION-ISSUE-001 through TASK-INTEGRATION-ISSUE-005).
 * Tests Jira/Linear issue provider connection, remote issue search, importing external issues as Conflux tasks,
 * and status synchronization.
 */

import { test, expect } from "@playwright/test";
import http from "node:http";
import type { AddressInfo } from "node:net";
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

test.describe("Issue Tracking Integration (Section 51, TASK-INTEGRATION-ISSUE-001..005)", () => {
  let mockServer: http.Server;
  let serverPort: number;

  test.beforeAll(async () => {
    mockServer = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");

      // Jira mock endpoints
      if (req.url?.includes("/myself")) {
        res.end(
          JSON.stringify({
            accountId: "jira-user-1",
            displayName: "Jira Engineer",
            emailAddress: "engineer@jira.local",
            active: true,
          }),
        );
        return;
      }

      if (req.url?.includes("/project")) {
        res.end(
          JSON.stringify([
            {
              id: "10001",
              key: "ENG",
              name: "Engineering Core",
              description: "Core engineering project",
            },
          ]),
        );
        return;
      }

      if (req.url?.includes("/search")) {
        res.end(
          JSON.stringify({
            issues: [
              {
                id: "jira-101",
                key: "ENG-101",
                fields: {
                  summary: "Refactor auth engine",
                  description: "Improve token storage and session expiry",
                  status: { name: "To Do" },
                  priority: { name: "High" },
                  updated: new Date().toISOString(),
                  created: new Date().toISOString(),
                },
              },
            ],
            total: 1,
          }),
        );
        return;
      }

      if (req.url?.includes("/transitions")) {
        if (req.method === "POST") {
          res.statusCode = 204;
          res.end();
          return;
        }
        res.end(
          JSON.stringify({
            transitions: [
              { id: "31", name: "In Progress" },
              { id: "41", name: "Done" },
            ],
          }),
        );
        return;
      }

      if (req.url?.includes("/comment")) {
        res.statusCode = 201;
        res.end(JSON.stringify({ id: "comment-1" }));
        return;
      }

      if (req.url?.includes("/issue/")) {
        res.end(
          JSON.stringify({
            id: "jira-101",
            key: "ENG-101",
            fields: {
              summary: "Refactor auth engine",
              description: "Improve token storage and session expiry",
              status: { name: "To Do" },
              priority: { name: "High" },
              project: { key: "ENG" },
              updated: new Date().toISOString(),
              created: new Date().toISOString(),
            },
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

  test("connects Jira, browses and imports issues, updates task status, and syncs", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "issue-tracking-workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // 1. Switch to Issues sidebar tab
    await openSidebarView(window, "integrations");
    const issuesTab = window.getByTestId("sidebar-tab-issues");
    await expect(issuesTab).toBeVisible();
    await issuesTab.click();

    const issuesPanel = window.getByTestId("issues-panel");
    await expect(issuesPanel).toBeVisible();

    // Initial state: no provider connected
    await expect(issuesPanel).toContainText("No provider connected");

    // 2. Open Connect Provider modal
    const connectBtn = window.getByTestId("btn-connect-account");
    await expect(connectBtn).toBeVisible();
    await connectBtn.click();

    const connectModal = window.getByTestId("connect-modal");
    await expect(connectModal).toBeVisible();

    // Fill connect form for Jira
    await window.getByTestId("connect-name-input").fill("Team Jira Cloud");
    await window.getByTestId("connect-url-input").fill(`http://127.0.0.1:${serverPort}`);
    await window.getByTestId("connect-credential-input").fill("valid-mock-jira-token");
    await window.getByTestId("connect-email-input").fill("engineer@jira.local");

    await window.getByTestId("btn-submit-connect").click();

    // Modal closes and active provider badge appears
    await expect(connectModal).not.toBeVisible();
    const activeBadge = window.getByTestId("active-provider-badge");
    await expect(activeBadge).toBeVisible();
    await expect(activeBadge).toContainText("jira: Team Jira Cloud");

    // 3. Switch to Browse Remote Issues tab
    const browseTab = window.getByTestId("subtab-browse");
    await expect(browseTab).toBeVisible();
    await browseTab.click();

    // Click search
    const searchBtn = window.getByTestId("btn-search-issues");
    await expect(searchBtn).toBeVisible();
    await searchBtn.click();

    // Remote issue ENG-101 should appear
    const remoteIssue = window.getByTestId("remote-issue-jira-101");
    await expect(remoteIssue).toBeVisible();
    await expect(remoteIssue).toContainText("ENG-101");
    await expect(remoteIssue).toContainText("Refactor auth engine");

    // 4. Import issue as Conflux Task
    const importBtn = window.getByTestId("btn-import-issue-jira-101");
    await expect(importBtn).toBeVisible();
    await importBtn.click();

    // Verify success banner
    const successBanner = window.getByTestId("issue-success-banner");
    await expect(successBanner).toBeVisible();
    await expect(successBanner).toContainText("Imported task");

    // 5. Switch to Tasks tab
    const tasksTab = window.getByTestId("subtab-tasks");
    await expect(tasksTab).toBeVisible();
    await tasksTab.click();

    // Task should be listed
    await expect(window.locator('[data-testid^="task-item-"]')).toBeVisible();
    await expect(window.locator('[data-testid^="task-item-"]')).toContainText("Refactor auth engine");
    await expect(window.locator('[data-testid^="task-item-"]')).toContainText("ENG-101");

    // 6. Change status to in_progress
    const statusSelect = window.locator('select[data-testid^="task-status-select-"]');
    await expect(statusSelect).toBeVisible();
    await statusSelect.selectOption("in_progress");

    // 7. Sync All
    const syncAllBtn = window.getByTestId("btn-sync-all");
    await expect(syncAllBtn).toBeVisible();
    await syncAllBtn.click();

    // Sync banner appears
    await expect(successBanner).toBeVisible();

    // 8. Switch to Accounts tab
    const accountsTab = window.getByTestId("subtab-accounts");
    await expect(accountsTab).toBeVisible();
    await accountsTab.click();

    // Test connection
    const testConnBtn = window.locator('button[data-testid^="btn-test-connection-"]');
    await expect(testConnBtn).toBeVisible();
    await testConnBtn.click();

    // Verification checkmark
    await expect(window.locator('[data-testid^="connection-item-"]')).toContainText("✓");

    // Disconnect
    const disconnectBtn = window.locator('button[data-testid^="btn-disconnect-"]');
    await expect(disconnectBtn).toBeVisible();
    await disconnectBtn.click();

    // Verify accounts list is empty
    await expect(window.locator('[data-testid^="connection-item-"]')).toHaveCount(0);

    await close();
  });
});
