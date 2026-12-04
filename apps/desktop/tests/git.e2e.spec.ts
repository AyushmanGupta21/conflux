import { test, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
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

test.describe("git", () => {
  test("displays Git status, stages files, and commits changes", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    // Initialize real git repo inside projectDir
    await execFileAsync("git", ["init"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.name", "Conflux Tester"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.email", "test@conflux.dev"], { cwd: projectDir });

    // Create initial commit
    await writeFile(join(projectDir, "README.md"), "# Git Demo Project");
    await execFileAsync("git", ["add", "README.md"], { cwd: projectDir });
    await execFileAsync("git", ["commit", "-m", "initial commit"], { cwd: projectDir });

    // Create a new untracked file and modify README
    await writeFile(join(projectDir, "notes.txt"), "some notes");
    await writeFile(join(projectDir, "README.md"), "# Git Demo Project\nUpdated content.");

    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: projectDir });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // Switch to Git tab in sidebar
    const gitTab = window.locator("[data-testid='sidebar-tab-git']");
    await expect(gitTab).toBeVisible();
    await gitTab.click();

    // Verify Git panel is rendered
    const gitPanel = window.locator("[data-testid='git-panel']");
    await expect(gitPanel).toBeVisible();

    // Verify unstaged list contains both files
    const unstagedList = window.locator("[data-testid='git-unstaged-list']");
    await expect(unstagedList).toContainText("notes.txt");
    await expect(unstagedList).toContainText("README.md");

    // Click stage button for notes.txt
    const stageNotesBtn = window.locator("[data-testid='git-stage-notes.txt']");
    await expect(stageNotesBtn).toBeVisible();
    await stageNotesBtn.click();

    // Verify notes.txt is moved to staged list
    const stagedList = window.locator("[data-testid='git-staged-list']");
    await expect(stagedList).toContainText("notes.txt");

    // Type commit message and commit
    const commitInput = window.locator("[data-testid='git-commit-input']");
    await commitInput.fill("feat: add notes file");

    const commitBtn = window.locator("[data-testid='git-commit-button']");
    await expect(commitBtn).toBeEnabled();
    await commitBtn.click();

    // The commit landed: "Staged Changes" is hidden once empty (as in VS Code), the
    // still-unstaged README stays under Changes, and git has the new commit.
    await expect(stagedList).toHaveCount(0);
    await expect(unstagedList).toContainText("README.md");
    await expect(unstagedList).not.toContainText("notes.txt");
    const { stdout: log } = await execFileAsync("git", ["log", "--oneline", "-1"], { cwd: projectDir });
    expect(log).toContain("feat: add notes file");

    await close();
  });

  test("publishes a branch and shows a sync message", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    const remoteDir = await createProjectDir();

    await execFileAsync("git", ["init", "--bare"], { cwd: remoteDir });

    await execFileAsync("git", ["init", "-b", "main"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.name", "Conflux Tester"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.email", "test@conflux.dev"], { cwd: projectDir });
    await execFileAsync("git", ["remote", "add", "origin", remoteDir], { cwd: projectDir });
    await writeFile(join(projectDir, "README.md"), "# Git Demo Project");
    await execFileAsync("git", ["add", "README.md"], { cwd: projectDir });
    await execFileAsync("git", ["commit", "-m", "initial commit"], { cwd: projectDir });

    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: projectDir });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    const gitTab = window.locator("[data-testid='sidebar-tab-git']");
    await gitTab.click();
    await expect(window.locator("[data-testid='git-panel']")).toBeVisible();

    // No upstream configured yet -> the "…" menu's push item reads "Publish Branch".
    await window.getByTestId("git-more-actions").click();
    const publishButton = window.locator("[data-testid='git-push-button']");
    await expect(publishButton).toHaveText("Publish Branch");
    await publishButton.click();

    const confirmDialog = window.locator("[data-testid='git-push-confirm']");
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog).toContainText("Publish branch 'main'");

    await window.locator("[data-testid='git-push-confirm-yes']").click();

    await expect(window.locator("[data-testid='git-sync-message']")).toBeVisible();

    // The bare remote now has the branch.
    const { stdout } = await execFileAsync("git", ["branch"], { cwd: remoteDir });
    expect(stdout).toContain("main");

    await close();
  });

  test("initializes a repository from the Source Control empty state and keeps it after restart", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await writeFile(join(projectDir, "notes.txt"), "some notes");
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "fresh", gitRoot: null });

    {
      // app.close() (not the helper's close()) keeps the profile for the restart below.
      const { app } = await launchApp([], userDataDir);
      try {
        const window = await app.firstWindow();
        await expect(window.locator(".workspace-git")).toHaveText("No Git repository");
        await window.locator("[data-testid='sidebar-tab-git']").click();

        const initBtn = window.getByTestId("git-init-btn");
        await expect(initBtn).toBeVisible();
        await initBtn.click();

        // The panel switches to the real repository view with the untracked file listed.
        await expect(window.getByTestId("git-unstaged-list")).toContainText("notes.txt", { timeout: 15_000 });
        await expect(initBtn).toHaveCount(0);
        // Explorer header follows the new repository without reopening the folder.
        await window.locator("[data-testid='sidebar-tab-files']").click();
        await expect(window.locator(".workspace-git")).toHaveText("Git repository detected");
        // VCS metadata stays out of the explorer, and the unborn branch shows its real name.
        await expect(window.getByRole("button", { name: "notes.txt" })).toBeVisible();
        await expect(window.getByRole("button", { name: ".git" })).toHaveCount(0);
        await expect(window.getByTestId("statusbar-git-branch")).toBeVisible();
        await expect(window.getByTestId("statusbar-git-branch")).not.toHaveText(/^\s*(No|HEAD)?\s*$/);
      } finally {
        await app.close();
      }
    }

    expect((await stat(join(projectDir, ".git"))).isDirectory()).toBe(true);

    // Restart: the persisted workspace record now carries the git root.
    {
      const { app, close } = await launchApp([], userDataDir);
      try {
        const window = await app.firstWindow();
        await expect(window.getByTestId("explorer-workspace-name")).toBeVisible();
        await window.locator("[data-testid='sidebar-tab-git']").click();
        await expect(window.getByTestId("git-unstaged-list")).toContainText("notes.txt", { timeout: 15_000 });
        await expect(window.getByTestId("git-init-btn")).toHaveCount(0);
      } finally {
        await close();
      }
    }
  });

  test("clones a repository from the Welcome screen and opens it as the workspace", async () => {
    // A local origin with one commit, reachable through a file:// URL.
    const origin = await createProjectDir();
    await execFileAsync("git", ["init"], { cwd: origin });
    await execFileAsync("git", ["config", "user.name", "Conflux Tester"], { cwd: origin });
    await execFileAsync("git", ["config", "user.email", "test@conflux.dev"], { cwd: origin });
    await writeFile(join(origin, "README.md"), "# Cloned project");
    await execFileAsync("git", ["add", "README.md"], { cwd: origin });
    await execFileAsync("git", ["commit", "-m", "initial commit"], { cwd: origin });
    const parentDir = await createProjectDir();
    const originUrl = pathToFileURL(origin).href;
    const repoName = basename(origin);

    // The native folder picker cannot be driven by Playwright: the debug build's test hook
    // answers it with `parentDir` (CONFLUX_E2E_PICK_FOLDER).
    const { app, close } = await launchApp([], undefined, { CONFLUX_E2E_PICK_FOLDER: parentDir });
    try {
      const window = await app.firstWindow();

      await window.getByTestId("welcome-clone-repo-btn").click();
      await expect(window.getByTestId("clone-dialog")).toBeVisible();

      // Unsafe transports are refused before git runs.
      await window.getByTestId("clone-url-input").fill("ext::calc.exe");
      await window.getByTestId("clone-submit-btn").click();
      await expect(window.getByTestId("clone-error")).toContainText("not allowed");

      await window.getByTestId("clone-url-input").fill(originUrl);
      await window.getByTestId("clone-submit-btn").click();
      await expect(window.getByTestId("clone-dialog")).toBeHidden({ timeout: 30_000 });

      await expect(window.getByTestId("explorer-workspace-name")).toHaveText(repoName);
      await expect(window.getByRole("button", { name: "README.md" })).toBeVisible();
      await expect(window.locator(".workspace-git")).toHaveText("Git repository detected");
      expect((await stat(join(parentDir, repoName, ".git"))).isDirectory()).toBe(true);

      // Cloning again into the same place is refused instead of overwriting.
      await window.keyboard.press("Control+Shift+P");
      await window.locator("#quick-open-input").fill(">clone");
      await window.getByTestId("command-git.clone").click();
      await window.getByTestId("clone-url-input").fill(originUrl);
      await window.getByTestId("clone-submit-btn").click();
      await expect(window.getByTestId("clone-error")).toContainText("already exists");
    } finally {
      await close();
    }
  });
});
