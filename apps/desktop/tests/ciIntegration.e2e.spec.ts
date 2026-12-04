/**
 * E2E spec for CI Integrations (Section 52, TASK-CI-001 through TASK-CI-005).
 * Tests:
 * 1. CI provider registration and switching (GitHub Actions / GitLab CI).
 * 2. Triggering remote CI pipeline run from desktop UI.
 * 3. Viewing pipeline runs list, status badges, and jobs breakdown.
 * 4. Viewing real-time / cached job logs in modal viewer.
 * 5. Mapping CI run outcome into Verification system for unified confidence.
 * 6. Opening CI view via Command Palette.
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

test.describe("CI Integrations (Section 52, TASK-CI-001..005)", () => {
  let mockServer: http.Server;
  let serverPort: number;

  test.beforeAll(async () => {
    mockServer = http.createServer((req, res) => {
      // Remote Git endpoints for linking: repositories list checked before generic /user
      if (req.url?.includes("/search/repositories") || req.url?.includes("/user/repos")) {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify([
            {
              id: 999,
              full_name: "conflux-org/cloud-backend",
              name: "cloud-backend",
              owner: { login: "conflux-org" },
              description: "CI Integration Test Repo",
              private: false,
              default_branch: "main",
              clone_url: "https://example.com/conflux-org/cloud-backend.git",
              html_url: "https://example.com/conflux-org/cloud-backend",
            },
          ]),
        );
        return;
      }

      if (req.url?.includes("/user")) {
        res.setHeader("Content-Type", "application/json");
        res.setHeader("x-oauth-scopes", "repo, workflow");
        res.end(
          JSON.stringify({
            login: "conflux-ci-admin",
            id: 8888,
            avatar_url: "https://example.com/avatar.png",
          }),
        );
        return;
      }

      // CI: Trigger workflow dispatch
      if (req.url?.includes("/actions/workflows/") && req.url.includes("/dispatches") && req.method === "POST") {
        res.statusCode = 204;
        res.end();
        return;
      }

      // CI: Job Logs
      if (req.url?.includes("/actions/jobs/") && req.url.includes("/logs")) {
        res.setHeader("Content-Type", "text/plain");
        res.end(
          "2026-09-08T10:00:15Z [INFO] Initializing test suite runner\n" +
          "2026-09-08T10:01:00Z [INFO] PASS src/main/ci/ciService.test.ts\n" +
          "2026-09-08T10:02:29Z [SUCCESS] 42 tests passed, 0 failed, duration: 134s\n",
        );
        return;
      }

      // CI: Run Jobs
      if (req.url?.includes("/actions/runs/") && req.url.includes("/jobs")) {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            total_count: 2,
            jobs: [
              {
                id: 2001,
                run_id: 1001,
                name: "unit-tests",
                status: "completed",
                conclusion: "success",
                started_at: "2026-09-08T10:00:15Z",
                completed_at: "2026-09-08T10:02:30Z",
                html_url: "http://example.com/actions/runs/1001/job/2001",
                steps: [
                  { name: "Set up Node", status: "completed", conclusion: "success", number: 1 },
                  { name: "Run tests", status: "completed", conclusion: "success", number: 2 },
                ],
              },
              {
                id: 2002,
                run_id: 1001,
                name: "e2e-tests",
                status: "completed",
                conclusion: "success",
                started_at: "2026-09-08T10:02:35Z",
                completed_at: "2026-09-08T10:04:55Z",
                html_url: "http://example.com/actions/runs/1001/job/2002",
                steps: [
                  { name: "Run Playwright", status: "completed", conclusion: "success", number: 1 },
                ],
              },
            ],
          }),
        );
        return;
      }

      // CI: Single Run Details
      if (req.url?.includes("/actions/runs/1001")) {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            id: 1001,
            name: "Build & Test Pipeline",
            head_sha: "abc1234567890",
            head_branch: "main",
            status: "completed",
            conclusion: "success",
            html_url: "http://example.com/actions/runs/1001",
            actor: { login: "ci-bot" },
            created_at: "2026-09-08T10:00:00Z",
            updated_at: "2026-09-08T10:05:00Z",
            run_started_at: "2026-09-08T10:00:10Z",
          }),
        );
        return;
      }

      // CI: Workflow runs list or general runs list
      if (req.url?.includes("/actions/runs") || req.url?.includes("/runs")) {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            total_count: 1,
            workflow_runs: [
              {
                id: 1001,
                name: "Build & Test Pipeline",
                head_sha: "abc1234567890",
                head_branch: "main",
                status: "completed",
                conclusion: "success",
                html_url: "http://example.com/actions/runs/1001",
                actor: { login: "ci-bot" },
                created_at: "2026-09-08T10:00:00Z",
                updated_at: "2026-09-08T10:05:00Z",
                run_started_at: "2026-09-08T10:00:10Z",
              },
            ],
          }),
        );
        return;
      }

      res.setHeader("Content-Type", "application/json");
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

  test("triggers CI pipeline, inspects status, views logs, maps to verification, and uses palette", async () => {
    test.setTimeout(60000);
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    // 1. Initialize local Git repo
    await execFileAsync("git", ["init"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.name", "CI Tester"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.email", "ci-tester@conflux.dev"], { cwd: projectDir });

    await writeFile(join(projectDir, "README.md"), "# CI Test Project\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: projectDir });
    await execFileAsync("git", ["commit", "-m", "chore: init"], { cwd: projectDir });

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "ci-workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // 2. Open Git panel -> Remotes -> Link account to mock server
    const gitTab = window.getByTestId("sidebar-tab-git");
    await expect(gitTab).toBeVisible();
    await gitTab.click();

    // Pull Requests / Branch Protection / Remote Connections live in the "…" menu.

    await window.getByTestId("git-more-actions").click();

    const remotesTab = window.getByTestId("git-tab-remotes");
    await expect(remotesTab).toBeVisible();
    await remotesTab.click();

    const connectBtn = window.getByTestId("git-connect-account-btn");
    await expect(connectBtn).toBeVisible();
    await connectBtn.click();

    const nameInput = window.getByTestId("git-connect-name-input");
    await nameInput.fill("Mock CI GitHub");

    const tokenInput = window.getByTestId("git-connect-token-input");
    await tokenInput.fill("mock-token-123");

    const instanceUrlInput = window.getByTestId("git-connect-instance-url-input");
    await instanceUrlInput.fill(`http://127.0.0.1:${serverPort}`);

    const submitBtn = window.getByTestId("git-connect-submit-btn");
    await submitBtn.click();

    const discoverBtn = window.getByTestId("git-discover-repos-btn");
    await expect(discoverBtn).toBeVisible();
    await discoverBtn.click();

    const linkRepoBtn = window.getByTestId("git-link-repo-cloud-backend");
    await expect(linkRepoBtn).toBeVisible();
    await linkRepoBtn.click();

    // 3. Navigate to CI panel via sidebar
    await openSidebarView(window, "integrations");
    const ciTab = window.getByTestId("sidebar-tab-ci");
    await expect(ciTab).toBeVisible();
    await ciTab.click();

    const ciPanel = window.getByTestId("ci-panel");
    await expect(ciPanel).toBeVisible();

    // 4. Trigger CI Run via Modal
    const triggerBtn = window.getByTestId("btn-trigger-ci");
    await expect(triggerBtn).toBeVisible();
    await triggerBtn.click();

    const triggerModal = window.getByTestId("ci-trigger-modal");
    await expect(triggerModal).toBeVisible();

    const workflowInput = window.getByTestId("ci-trigger-workflow-input");
    await workflowInput.fill("ci.yml");

    const branchInput = window.getByTestId("ci-trigger-branch-input");
    await branchInput.fill("main");

    const submitTriggerBtn = window.getByTestId("btn-submit-trigger-ci");
    await submitTriggerBtn.click();

    // Modal closes upon successful dispatch
    await expect(triggerModal).not.toBeVisible();

    // Verify success banner appears
    const successBanner = window.getByTestId("ci-success-banner");
    await expect(successBanner).toBeVisible();
    await expect(successBanner).toContainText("Triggered CI pipeline: ci.yml (github_actions)");

    // 5. Inspect the newly recorded CI run card and status
    const runCard = window.locator("[data-testid^='ci-run-']").first();
    await expect(runCard).toBeVisible();
    await expect(runCard).toContainText("GH Actions");
    await expect(runCard).toContainText("main");

    // 6. View job logs
    const viewLogsBtn = window.getByTestId("btn-view-logs-2001");
    await expect(viewLogsBtn).toBeVisible();
    await viewLogsBtn.click();

    const logModal = window.getByTestId("ci-log-modal");
    await expect(logModal).toBeVisible();
    await expect(logModal).toContainText("unit-tests Logs");

    // Filter log content
    const logFilterInput = window.getByTestId("ci-log-filter-input");
    await logFilterInput.fill("42 tests passed");
    await expect(logModal).toContainText("42 tests passed, 0 failed");

    // Close log modal
    const closeLogBtn = window.getByTestId("btn-close-ci-logs");
    await closeLogBtn.click();
    await expect(logModal).not.toBeVisible();

    // 7. Map CI run to Verification
    const mapVerificationBtn = window.locator("[data-testid^='btn-map-verification-']").first();
    await expect(mapVerificationBtn).toBeVisible();
    await mapVerificationBtn.click();

    await expect(successBanner).toBeVisible();
    await expect(successBanner).toContainText("Mapped CI outcome to local verification graph");

    // 8. Verify Command Palette integration: switch away to Files then open CI via palette
    const filesTab = window.getByTestId("sidebar-tab-files");
    await filesTab.click();
    await expect(ciPanel).not.toBeVisible();

    // Open command palette via Commands button
    await openCommandPalette(window);

    const modal = window.locator("#quick-open-modal");
    await expect(modal).toBeVisible();

    const input = window.locator("#quick-open-input");
    await expect(input).toBeVisible();
    await input.focus();
    await expect(input).toBeFocused();

    // Type ">CI" to filter commands
    await input.fill(">CI");

    const ciCommand = window.locator("[data-testid='command-view.showCi']");
    await expect(ciCommand).toBeVisible({ timeout: 5000 });
    await ciCommand.click();

    // Modal closes and CI panel is active again
    await expect(modal).not.toBeVisible();
    await expect(ciPanel).toBeVisible();
    await expect(ciTab).toHaveAttribute("aria-selected", "true");

    await close();
  });
});
