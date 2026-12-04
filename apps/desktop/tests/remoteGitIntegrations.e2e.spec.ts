/**
 * E2E spec for Remote Git Integrations (Section 50, TASK-INTEGRATION-GIT-001 through TASK-INTEGRATION-GIT-006).
 * Tests connecting a remote account (GitHub Enterprise Server mock), testing connection,
 * discovering repositories, linking to workspace, and syncing remote PR and CI checks metadata.
 */

import { test, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";

const execFileAsync = promisify(execFile);

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("Remote Git Integrations (Section 50, TASK-INTEGRATION-GIT-001..006)", () => {
  let mockServer: http.Server;
  let serverPort: number;

  test.beforeAll(async () => {
    mockServer = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");

      if (req.url?.includes("/search/repositories") || req.url?.includes("/user/repos")) {
        res.end(
          JSON.stringify([
            {
              id: 101,
              full_name: "conflux-org/cloud-backend",
              name: "cloud-backend",
              owner: { login: "conflux-org" },
              description: "High-performance synchronization backend",
              private: false,
              default_branch: "main",
              clone_url: "https://github.example.com/conflux-org/cloud-backend.git",
              html_url: "https://github.example.com/conflux-org/cloud-backend",
              stargazers_count: 88,
              forks_count: 12,
              open_issues_count: 2,
              updated_at: new Date().toISOString(),
            },
          ]),
        );
        return;
      }

      if (req.url?.includes("/repos/conflux-org/cloud-backend/pulls")) {
        res.end(
          JSON.stringify([
            {
              id: 701,
              number: 25,
              title: "feat(sync): bidirectional sync engine",
              body: "Remote metadata sync implementation",
              state: "open",
              draft: false,
              head: { ref: "feat/remote-sync" },
              base: { ref: "main" },
              user: { login: "conflux-dev" },
              html_url: "https://github.example.com/conflux-org/cloud-backend/pull/25",
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          ]),
        );
        return;
      }

      if (req.url?.includes("/repos/conflux-org/cloud-backend/branches")) {
        res.end(
          JSON.stringify([
            { name: "main", commit: { sha: "commit-sha-main-12345" }, protected: true },
          ]),
        );
        return;
      }

      if (req.url?.includes("/check-runs")) {
        res.end(
          JSON.stringify({
            check_runs: [
              {
                id: 901,
                name: "test/unit-and-e2e",
                status: "completed",
                conclusion: "success",
                html_url: "https://github.example.com/conflux-org/cloud-backend/actions/runs/901",
                started_at: new Date().toISOString(),
                completed_at: new Date().toISOString(),
              },
            ],
          }),
        );
        return;
      }

      if (req.url?.includes("/user")) {
        res.setHeader("x-oauth-scopes", "repo, read:user, admin:repo_hook");
        res.end(
          JSON.stringify({
            login: "conflux-enterprise-admin",
            id: 12345,
            avatar_url: "https://github.example.com/avatars/admin.png",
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

  test("connects remote provider, discovers repositories, links workspace, and syncs metadata", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    // 1. Initialize local Git repo
    await execFileAsync("git", ["init"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.name", "Conflux Remote Tester"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.email", "remote-tester@conflux.dev"], { cwd: projectDir });

    await writeFile(join(projectDir, "README.md"), "# Remote Git Integration Workspace\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: projectDir });
    await execFileAsync("git", ["commit", "-m", "chore: initialize project"], { cwd: projectDir });

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "remote-git-workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // 2. Open Git panel
    const gitTab = window.getByTestId("sidebar-tab-git");
    await expect(gitTab).toBeVisible();
    await gitTab.click();

    const gitPanel = window.getByTestId("git-panel");
    await expect(gitPanel).toBeVisible();

    // 3. Switch to Remote Providers subtab
    // Pull Requests / Branch Protection / Remote Connections live in the "…" menu.
    await window.getByTestId("git-more-actions").click();
    const remotesTab = window.getByTestId("git-tab-remotes");
    await expect(remotesTab).toBeVisible();
    await remotesTab.click();

    const remotesView = window.getByTestId("git-remotes-view");
    await expect(remotesView).toBeVisible();

    // Initial state: not linked, no connections
    const linkCard = window.getByTestId("git-remote-link-card");
    await expect(linkCard).toBeVisible();
    await expect(linkCard).toContainText("No remote repository linked");

    // 4. Open Connect Account Modal
    const connectBtn = window.getByTestId("git-connect-account-btn");
    await expect(connectBtn).toBeVisible();
    await connectBtn.click();

    const connectModal = window.getByTestId("git-connect-modal");
    await expect(connectModal).toBeVisible();

    // Fill connect form
    const nameInput = window.getByTestId("git-connect-name-input");
    await nameInput.fill("Enterprise GitHub");

    const tokenInput = window.getByTestId("git-connect-token-input");
    await tokenInput.fill("ghp_valid_mock_token_for_e2e_test");

    const instanceUrlInput = window.getByTestId("git-connect-instance-url-input");
    await instanceUrlInput.fill(`http://127.0.0.1:${serverPort}`);

    const submitBtn = window.getByTestId("git-connect-submit-btn");
    await submitBtn.click();

    // Modal closes and connection appears
    await expect(connectModal).not.toBeVisible();
    const connItem = window.getByTestId("git-connection-Enterprise GitHub");
    await expect(connItem).toBeVisible();
    await expect(connItem).toContainText("github");
    await expect(connItem).toContainText("connected");

    // 5. Discover Repositories
    const discoverBtn = window.getByTestId("git-discover-repos-btn");
    await expect(discoverBtn).toBeVisible();
    await discoverBtn.click();

    // Discovered repo card should appear
    const discoveredRepoCard = window.getByTestId("git-discovered-repo-cloud-backend");
    await expect(discoveredRepoCard).toBeVisible();
    await expect(discoveredRepoCard).toContainText("conflux-org/cloud-backend");

    // 6. Link Workspace to Remote Repository
    const linkRepoBtn = window.getByTestId("git-link-repo-cloud-backend");
    await expect(linkRepoBtn).toBeVisible();
    await linkRepoBtn.click();

    // Linked card updates
    await expect(linkCard).toContainText("conflux-org/cloud-backend");
    await expect(linkCard).toContainText("Default branch: main");

    // 7. Sync Remote Metadata
    const syncRemoteBtn = window.getByTestId("git-sync-remote-btn");
    await expect(syncRemoteBtn).toBeVisible();
    await syncRemoteBtn.click();

    // Sync summary appears with PRs and checks
    const syncSummary = window.getByTestId("git-sync-summary");
    await expect(syncSummary).toBeVisible();
    await expect(syncSummary).toContainText("Synced 1 PRs");

    // 8. Verify synced PR appears in Pull Requests tab
    // Pull Requests / Branch Protection / Remote Connections live in the "…" menu.
    await window.getByTestId("git-more-actions").click();
    const prsTab = window.getByTestId("git-tab-prs");
    await prsTab.click();

    const prItem = window.getByTestId("git-pr-item-25");
    await expect(prItem).toBeVisible();
    await expect(prItem).toContainText("feat(sync): bidirectional sync engine");

    // 9. Switch back to Remote Providers and Disconnect
    await window.getByTestId("git-more-actions").click();
    await remotesTab.click();
    await expect(remotesView).toBeVisible();

    const disconnectBtn = window.getByRole("button", { name: "Disconnect" });
    await disconnectBtn.click();

    // Connection removed
    await expect(connItem).not.toBeVisible();

    await close();
  });
});
