/**
 * E2E spec for Verification Maturity (Section 48, TASK-VERIFY-020 through TASK-VERIFY-026).
 * Tests DAG pipeline graph execution, stage chips, human review evidence modal, and signing.
 */

import { test, expect } from "@playwright/test";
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

test.describe("Verification Maturity (Section 48, TASK-VERIFY-020..026)", () => {
  test("Problems panel displays pipeline controls, executes DAG graph, and captures human review evidence", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "demo",
      gitRoot: null,
    });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // 1. Click the Problems sidebar tab
    await openSidebarView(window, "problems");

    // 2. Verify problems panel & buttons are visible
    const panel = window.getByTestId("verification-problems-panel");
    await expect(panel).toBeVisible();

    const runPipelineBtn = window.getByTestId("run-pipeline-btn");
    await expect(runPipelineBtn).toBeVisible();

    const recordReviewBtn = window.getByTestId("record-review-btn");
    await expect(recordReviewBtn).toBeVisible();

    // 3. Execute DAG pipeline
    await runPipelineBtn.click();

    // 4. Verify pipeline stages render
    const graphView = window.getByTestId("pipeline-graph-view");
    await expect(graphView).toBeVisible({ timeout: 10000 });
    await expect(window.getByTestId("pipeline-stage-typecheck")).toBeVisible();

    // 5. Open human review evidence modal
    await recordReviewBtn.click();
    const modal = window.getByTestId("human-review-modal");
    await expect(modal).toBeVisible();

    // 6. Enter notes and approve
    const notesInput = window.getByTestId("review-notes-input");
    await notesInput.fill("Architecture sign-off: verified cleanly.");

    const approveBtn = window.getByTestId("review-approve-btn");
    await approveBtn.click();

    // 7. Modal closes and evidence section renders
    await expect(modal).not.toBeVisible();
    const evidenceSection = window.getByTestId("human-evidence-section");
    await expect(evidenceSection).toBeVisible();
    await expect(evidenceSection.locator("text=Architecture sign-off")).toBeVisible();

    await close();
  });
});
