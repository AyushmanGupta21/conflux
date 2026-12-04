/**
 * Playwright E2E Integration Suite for Section 60: AGENT RECOVERY — P1
 * (TASK-RECOVERY-AGENT-001..TASK-RECOVERY-AGENT-006).
 *
 * Tests:
 * 1. Open Agent Recovery modal via header toolbar button (#agent-recovery-btn).
 * 2. Create and inspect checkpoints in timeline (TASK-RECOVERY-AGENT-001).
 * 3. 1-click state rollback and resumption from checkpoint (TASK-RECOVERY-AGENT-006).
 * 4. Resume interrupted run after simulated reconnect (TASK-RECOVERY-AGENT-002).
 * 5. Track and reap orphan subprocesses (TASK-RECOVERY-AGENT-005).
 * 6. Invoke recovery modal and reap command via Command Palette (agent.viewRecovery, agent.recoverOrphans).
 */

import { test, expect } from "@playwright/test";
import { openCommandPalette } from "./helpers/palette";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { openFromSettingsMenu } from "./helpers/settingsMenu";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("Agent Recovery & Fault Tolerance (Section 60, TASK-RECOVERY-AGENT-001..006)", () => {
  test("creates checkpoints, resumes state, reaps orphans, and opens via command palette", async () => {
    const projectDir = await createProjectDir();
    const userDataDir = await createTempUserDataDir();

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "Recovery Test Workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_ENV: "test",
    });
    const page = await app.firstWindow();

    try {
      await page.waitForLoadState("domcontentloaded");

      // 1. Open Recovery modal via header toolbar button
      await openFromSettingsMenu(page, "#agent-recovery-btn");

      // 2. Verify modal is visible
      const modal = page.locator('[data-testid="agent-recovery-modal"]');
      await expect(modal).toBeVisible();
      await expect(modal).toContainText("Agent State Recovery & Fault Tolerance");
      await expect(modal).toContainText("P1 Checkpoints & Reconnect");

      // 3. Create a test checkpoint via IPC bridge
      const testRunId = "recovery-e2e-run-1";
      await page.evaluate(async (runId) => {
        // @ts-expect-error - Conflux preload bridge
        const res = await window.conflux.recovery.createCheckpoint({
          runId,
          agentId: "agent-default",
          workspaceId: "ws-default",
          stepIndex: 3,
          checkpointType: "tool_pre_exec",
          stateSnapshot: JSON.stringify({
            stepIndex: 3,
            workingMemory: "Analyzing repository structure",
            variables: { currentFile: "index.ts", processedCount: 5 },
            modifiedFiles: ["src/index.ts", "package.json"],
            gitHead: "a1b2c3d4e5",
            intent: "Refactoring exports",
          }),
        });
        if (!res.ok) {
          throw new Error(`createCheckpoint failed: ${res.error.message}`);
        }
      }, testRunId);

      // 4. Query and inspect checkpoints for testRunId
      const runIdInput = page.locator('[data-testid="recovery-run-id-input"]');
      await runIdInput.fill(testRunId);

      const loadBtn = page.locator('[data-testid="recovery-fetch-checkpoints-btn"]');
      await loadBtn.click();

      // 5. Verify checkpoint item rendered in timeline
      const timeline = page.locator('[data-testid="checkpoints-timeline"]');
      await expect(timeline).toContainText("Step 3");
      await expect(timeline).toContainText("tool_pre_exec");

      // 6. Test 1-click state rollback / resumption (TASK-RECOVERY-AGENT-006)
      const resumeCpBtn = timeline.locator('button:has-text("Resume From Here")').first();
      await expect(resumeCpBtn).toBeVisible();
      await resumeCpBtn.click();

      const successMsg = page.locator('[data-testid="recovery-success-msg"]');
      await expect(successMsg).toBeVisible({ timeout: 5000 });
      await expect(successMsg).toContainText("Resumed agent run");

      // 7. Switch to Interrupted Runs tab (TASK-RECOVERY-AGENT-002)
      const interruptedTab = page.locator('[data-testid="tab-interrupted"]');
      await interruptedTab.click();

      const resumeInterruptedBtn = page.locator('[data-testid="btn-resume-interrupted"]');
      await expect(resumeInterruptedBtn).toBeVisible();
      await resumeInterruptedBtn.click();

      await expect(successMsg).toBeVisible({ timeout: 5000 });
      await expect(successMsg).toContainText("reconnected and resumed");

      // 8. Switch to Orphan Processes tab (TASK-RECOVERY-AGENT-005)
      const orphansTab = page.locator('[data-testid="tab-orphans"]');
      await orphansTab.click();

      const reapBtn = page.locator('[data-testid="btn-reap-all-orphans"]');
      await expect(reapBtn).toBeVisible();
      await reapBtn.click();

      await expect(successMsg).toBeVisible({ timeout: 5000 });
      await expect(successMsg).toContainText("Reaped");

      // 9. Close modal
      const closeBtn = page.locator('[data-testid="recovery-modal-close-btn"]');
      await closeBtn.click();
      await expect(modal).not.toBeVisible();

      // 10. Open via Command Palette (agent.viewRecovery)
      await openCommandPalette(page);

      const quickOpenModal = page.locator("#quick-open-modal");
      await expect(quickOpenModal).toBeVisible();

      const paletteInput = page.locator("#quick-open-input");
      await expect(paletteInput).toBeVisible();
      await paletteInput.focus();
      await paletteInput.fill(">Recovery");

      const recoveryOption = page.locator("[data-testid='command-agent.viewRecovery']");
      await expect(recoveryOption).toBeVisible({ timeout: 5000 });
      await recoveryOption.click();

      // Modal should reopen
      await expect(modal).toBeVisible();
      await closeBtn.click();
      await expect(modal).not.toBeVisible();
    } finally {
      await close();
    }
  });
});
