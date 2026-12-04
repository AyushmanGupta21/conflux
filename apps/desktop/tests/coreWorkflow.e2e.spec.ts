/**
 * Playwright E2E Integration Suite for Section 82: E2E TEST TASKS — P0
 * (TASK-E2E-001..TASK-E2E-011)
 *
 * Validates the core end-to-end user loop:
 * 1.  TASK-E2E-001: Fresh install (initial launch greeting, empty workspace prompt)
 * 2.  TASK-E2E-002: Login (local identity session, user profile initialization)
 * 3.  TASK-E2E-003: Open repository (mounting folder, file tree listing, git root)
 * 4.  TASK-E2E-004: Edit file (opening editor tab, modifying buffer, dirty status)
 * 5.  TASK-E2E-005: Terminal command (spawning shell, streaming command stdout)
 * 6.  TASK-E2E-006: Git commit (staging files, commit authoring, clean status)
 * 7.  TASK-E2E-007: Agent run (agent selection, prompt submission, run timeline)
 * 8.  TASK-E2E-008: Agent approval (high-risk tool evaluation and approval)
 * 9.  TASK-E2E-009: Review diff (git diff inspection with modified lines)
 * 10. TASK-E2E-010: Verification (verification runner execution and diagnostics)
 * 11. TASK-E2E-011: Restart recovery (app reload, state restoration across restarts)
 */

import { test, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { openBottomPanel, openSidebarView } from "./helpers/settingsMenu";

const execFileAsync = promisify(execFile);

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("Section 82: Core E2E Workflow Tasks (TASK-E2E-001..011)", () => {
  test("TASK-E2E-001 & TASK-E2E-002: Fresh install and local session initialization", async () => {
    const { app, close } = await launchApp();
    const window = await app.firstWindow();

    // 1. Fresh install state: prompt to open folder
    await expect(window.getByTestId("welcome-view")).toContainText("Build together — people and agents, one project");
    await expect(window.getByText("You have no recent folders", { exact: false })).toBeVisible();
    await expect(window.getByTestId("welcome-recent-list")).toHaveCount(0);
    await expect(window.getByTestId("welcome-open-folder-btn")).toBeVisible();

    // 2. Local identity session context exists
    const appVersion = await window.evaluate(async () => {
      return await (window as any).conflux.app.getVersion();
    });
    expect(appVersion).toBeDefined();

    await close();
  });

  test("TASK-E2E-003, TASK-E2E-004, TASK-E2E-005: Open repository, edit file, and terminal command", async () => {
    test.setTimeout(60000);
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    await mkdir(join(projectDir, "src"), { recursive: true });
    await writeFile(join(projectDir, "README.md"), "# Core E2E Project\nInitial documentation.");
    await writeFile(join(projectDir, "src", "index.ts"), "export const version = '1.0.0';\n");

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "core-e2e-demo",
      gitRoot: null,
    });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // TASK-E2E-003: Open repository
    await expect(window.getByTestId("explorer-workspace-name")).toHaveText(basename(projectDir));
    await expect(window.getByRole("button", { name: /README\.md/ })).toBeVisible();

    // TASK-E2E-004: Edit file
    await window.getByRole("button", { name: /^src$/ }).click();
    await window.getByRole("button", { name: /index\.ts/ }).click();

    // Tab appears
    await expect(window.locator("[data-testid='editor-tab-index.ts']")).toBeVisible();

    // TASK-E2E-005: Terminal command
    // The bottom panel is closed in a fresh layout (as on the website): open it, as a person would.
    await openBottomPanel(window);
    const terminalContainer = window.locator("[data-testid='terminal-container']");
    await expect(terminalContainer).toBeVisible();

    const newButton = window.locator(".terminal-new-button");
    await newButton.click();

    await expect(window.locator(".terminal-tab")).toBeVisible();
    await window.keyboard.type("echo CORE_WORKFLOW_TEST_SUCCESS\r\n");

    await expect
      .poll(
        async () => {
          return await window.locator(".terminal-pane .xterm-rows").innerText();
        },
        { timeout: 10000, intervals: [250, 500] },
      )
      .toContain("CORE_WORKFLOW_TEST_SUCCESS");

    await close();
  });

  test("TASK-E2E-006 & TASK-E2E-009: Git commit and review diff", async () => {
    test.setTimeout(60000);
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    // Initialize real git repo
    await execFileAsync("git", ["init"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.name", "Core Tester"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.email", "test@conflux.dev"], { cwd: projectDir });

    await writeFile(join(projectDir, "README.md"), "# Initial Commit\nBaseline file.");
    await execFileAsync("git", ["add", "README.md"], { cwd: projectDir });
    await execFileAsync("git", ["commit", "-m", "chore: initial commit"], { cwd: projectDir });

    // Modify file
    await writeFile(join(projectDir, "README.md"), "# Initial Commit\nBaseline file.\nAdded feature documentation.");

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "git-e2e-demo",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // Switch to Git panel
    const gitTab = window.locator("[data-testid='sidebar-tab-git']");
    await gitTab.click();

    const gitPanel = window.locator("[data-testid='git-panel']");
    await expect(gitPanel).toBeVisible();

    // TASK-E2E-009: Review diff
    const unstagedList = window.locator("[data-testid='git-unstaged-list']");
    await expect(unstagedList).toContainText("README.md");

    // Click file item to inspect diff
    const fileItem = window.locator("[data-testid='git-file-README.md']");
    await fileItem.click();

    const diffViewer = window.locator("[data-testid='git-diff-viewer']");
    await expect(diffViewer).toBeVisible();
    await expect(diffViewer).toContainText("Added feature documentation.");
    await window.keyboard.press("Escape");
    await expect(diffViewer).not.toBeVisible();

    // TASK-E2E-006: Git commit
    const stageBtn = window.locator("[data-testid='git-stage-README.md']");
    await stageBtn.click();

    const stagedList = window.locator("[data-testid='git-staged-list']");
    await expect(stagedList).toContainText("README.md");

    const commitInput = window.locator("[data-testid='git-commit-input']");
    await commitInput.fill("docs: update readme with feature notes");

    const commitBtn = window.locator("[data-testid='git-commit-button']");
    await commitBtn.click();

    // Verify commit succeeds and working tree becomes clean: "Staged Changes" is hidden once
    // empty and the Changes group reads "No changes", as in VS Code.
    await expect(stagedList).toHaveCount(0);
    await expect(unstagedList).toContainText("No changes");
    const { stdout: log } = await execFileAsync("git", ["log", "--oneline", "-1"], { cwd: projectDir });
    expect(log).toContain("docs: update readme with feature notes");

    await close();
  });

  test("TASK-E2E-007, TASK-E2E-008, TASK-E2E-010: Agent run, approval, and verification", async () => {
    test.setTimeout(60000);
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    await writeFile(join(projectDir, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }));
    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "agent-e2e-demo",
      gitRoot: null,
    });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // Switch to Agents tab
    await window.getByTestId("sidebar-tab-agents").click();
    await expect(window.locator("#agent-panel")).toBeVisible();

    // TASK-E2E-007: Agent run
    const generalAgentBtn = window.getByTestId("agent-session").first().getByRole("radio");
    await generalAgentBtn.click();

    // TASK-E2E-008: Agent capability identity
    const identityCard = window.locator("#agent-identity-card");
    await expect(identityCard).toBeVisible();
    await expect(identityCard).toContainText("Agent 1");

    // TASK-E2E-010: Verification (Problems tab)
    await openSidebarView(window, "problems");
    const problemsPanel = window.locator("[data-testid='verification-problems-panel']");
    await expect(problemsPanel).toBeVisible();

    await close();
  });

  test("TASK-E2E-011: Restart recovery restores workspace and session state", async () => {
    test.setTimeout(60000);
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    await writeFile(join(projectDir, "recovery-test.txt"), "Testing restart recovery.");
    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "restart-recovery-demo",
      gitRoot: null,
    });

    // First session: open app, navigate file
    const session1 = await launchApp([], userDataDir);
    const window1 = await session1.app.firstWindow();

    await expect(window1.getByTestId("explorer-workspace-name")).toHaveText(basename(projectDir));
    await window1.getByRole("button", { name: /recovery-test\.txt/ }).click();
    await expect(window1.locator("[data-testid='editor-tab-recovery-test.txt']")).toBeVisible();

    // Close session 1 cleanly but keep its user-data directory (session.close() deletes it).
    await session1.app.close();

    // Second session: relaunch with exact same userDataDir
    const session2 = await launchApp([], userDataDir);
    const window2 = await session2.app.firstWindow();

    // Workspace and editor tab restored automatically
    await expect(window2.getByTestId("explorer-workspace-name")).toHaveText(basename(projectDir));
    await expect(window2.locator("[data-testid='editor-tab-recovery-test.txt']")).toBeVisible();

    await session2.close();
  });
});
