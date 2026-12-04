/**
 * E2E spec for Git Maturity (Section 49, TASK-GIT-020 through TASK-GIT-026).
 * Tests commit with provenance trailers, PR creation/inspection, review comments,
 * and branch protection rule configuration.
 */

import { test, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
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

test.describe("Git Maturity (Section 49, TASK-GIT-020..026)", () => {
  test("supports commit provenance, PR creation, review comments, and branch protection", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    // 1. Initialize real git repository
    await execFileAsync("git", ["init"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.name", "Conflux Tester"], { cwd: projectDir });
    await execFileAsync("git", ["config", "user.email", "tester@conflux.dev"], { cwd: projectDir });

    // Initial commit
    await writeFile(join(projectDir, "README.md"), "# Git Maturity Test Project\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: projectDir });
    await execFileAsync("git", ["commit", "-m", "chore: initial commit"], { cwd: projectDir });

    // Create a new branch and file change for the test
    await execFileAsync("git", ["checkout", "-b", "feat/maturity"], { cwd: projectDir });
    await writeFile(join(projectDir, "feature.ts"), "export const feature = 'git-maturity';\n");

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "git-maturity-workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // 2. Open Git tab
    const gitTab = window.getByTestId("sidebar-tab-git");
    await expect(gitTab).toBeVisible();
    await gitTab.click();

    const gitPanel = window.getByTestId("git-panel");
    await expect(gitPanel).toBeVisible();

    // 3. Stage the change and commit with Task ID provenance
    const stageAllBtn = window.getByTestId("git-stage-all");
    await expect(stageAllBtn).toBeVisible();
    await stageAllBtn.click();

    // "Link Commit to Task…" in the "…" menu reveals the task field.
    await window.getByTestId("git-more-actions").click();
    await window.getByTestId("git-link-task-item").click();
    const taskIdInput = window.getByTestId("git-task-id-input");
    await expect(taskIdInput).toBeVisible();
    await taskIdInput.fill("TASK-GIT-020");

    const commitInput = window.getByTestId("git-commit-input");
    await expect(commitInput).toBeVisible();
    await commitInput.fill("feat: implement git maturity features");

    const commitBtn = window.getByTestId("git-commit-button");
    await expect(commitBtn).toBeEnabled();
    await commitBtn.click();

    // Verify commit succeeded: "Staged Changes" is hidden once empty, and git has the commit.
    await expect(window.getByTestId("git-staged-list")).toHaveCount(0);
    await expect(window.getByTestId("git-unstaged-list")).not.toContainText("feature.ts");
    const { stdout: lastCommit } = await execFileAsync("git", ["log", "-1", "--format=%B"], { cwd: projectDir });
    expect(lastCommit).toContain("feat: implement git maturity features");

    // 4. Switch to Pull Requests tab and create PR
    // Pull Requests / Branch Protection / Remote Connections live in the "…" menu.
    await window.getByTestId("git-more-actions").click();
    const prsTab = window.getByTestId("git-tab-prs");
    await expect(prsTab).toBeVisible();
    await prsTab.click();

    const prSection = window.getByTestId("git-pr-section");
    await expect(prSection).toBeVisible();

    const newPrBtn = window.getByTestId("git-new-pr-btn");
    await expect(newPrBtn).toBeVisible();
    await newPrBtn.click();

    const newPrModal = window.getByTestId("git-new-pr-modal");
    await expect(newPrModal).toBeVisible();

    const prTitleInput = window.getByTestId("git-pr-title-input");
    await prTitleInput.fill("Feature: Comprehensive Git Maturity Subsystem");

    const prTaskInput = window.getByTestId("git-pr-task-input");
    await prTaskInput.fill("TASK-GIT-022");

    const prSubmitBtn = window.getByTestId("git-pr-submit-btn");
    await prSubmitBtn.click();

    // Modal closes and PR #1 appears
    await expect(newPrModal).not.toBeVisible();
    const prItem = window.getByTestId("git-pr-item-1");
    await expect(prItem).toBeVisible();

    // Click PR to inspect details
    await prItem.click();
    const prDetail = window.getByTestId("git-pr-detail-pane");
    await expect(prDetail).toBeVisible();

    // Add a review comment
    const commentFileInput = window.getByTestId("git-comment-file-input");
    await commentFileInput.fill("feature.ts");
    const commentContentInput = window.getByTestId("git-comment-content-input");
    await commentContentInput.fill("Architecture and tests look clean!");
    const addCommentBtn = window.getByTestId("git-add-comment-btn");
    await addCommentBtn.click();

    // Verify comment appears
    await expect(prDetail).toContainText("Architecture and tests look clean!");

    // 5. Switch to Branch Protection & Checks tab
    // Pull Requests / Branch Protection / Remote Connections live in the "…" menu.
    await window.getByTestId("git-more-actions").click();
    const protectionTab = window.getByTestId("git-tab-protection");
    await expect(protectionTab).toBeVisible();
    await protectionTab.click();

    const protectionSection = window.getByTestId("git-protection-section");
    await expect(protectionSection).toBeVisible();

    const rulePatternInput = window.getByTestId("git-rule-pattern-input");
    await rulePatternInput.fill("main");

    const saveRuleBtn = window.getByTestId("git-save-rule-btn");
    await saveRuleBtn.click();

    // Verify rule appears
    const ruleCard = window.getByTestId("git-rule-main");
    await expect(ruleCard).toBeVisible();
    await expect(ruleCard).toContainText("Pattern: main");

    await close();
  });
});
