/**
 * Playwright E2E Integration Suite for Section 68: UI/UX MATURITY — P1
 * (TASK-UI-020..TASK-UI-028, TASK-UI-030).
 *
 * Tests:
 * 1. Title bar ([data-testid="workspace-header"]) with command centre; branch in the status bar.
 * 2. Presence layer with the local human and real project agents.
 * 3. Agent panel (#agent-panel) with agent identity, status and a real run timeline.
 * 4. Conflict center in the Coordination view.
 * 5. Agent permissions manager.
 * 6. Bottom panel with Terminal, Problems, Verification and Timeline.
 * 7. Centralized shortcut registry toggles (Ctrl+B, Ctrl+J, Ctrl+Shift+B).
 *
 * All assertions use real application state; the app renders no sample data.
 */

import { test, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { openBottomPanel } from "./helpers/settingsMenu";

const pExecFile = promisify(execFile);

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("Section 68: UI/UX Maturity & Interactive Surface (TASK-UI-020..030)", () => {
  test("validates header, right inspector, bottom dock, agent cards, timeline, conflicts, permissions, and shortcuts", async () => {
    const projectDir = await createProjectDir();
    const userDataDir = await createTempUserDataDir();

    // Initialize git repository
    await pExecFile("git", ["init"], { cwd: projectDir });
    await pExecFile("git", ["config", "user.name", "Conflux Test"], { cwd: projectDir });
    await pExecFile("git", ["config", "user.email", "test@conflux.dev"], { cwd: projectDir });

    // Seed workspace
    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "UI UX Maturity Workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_ENV: "test",
    });
    const page = await app.firstWindow();

    try {
      await page.waitForLoadState("domcontentloaded");

      // 1. Title bar / workspace header (TASK-UI-020)
      const header = page.locator('[data-testid="workspace-header"]');
      await expect(header).toBeVisible({ timeout: 10000 });
      // VS Code-style command centre shows the workspace name; the branch lives in the status bar.
      const commandCentre = header.getByTestId("header-quickopen-btn");
      await expect(commandCentre).toBeVisible();
      await expect(commandCentre).toHaveAccessibleName(/Search files, commands, or agents/);
      // Restoring a workspace re-derives its name from the folder basename.
      await expect(commandCentre).toContainText(basename(projectDir));
      await expect(page.locator('[data-testid="statusbar-git-branch"]')).toBeVisible();

      // Presence layer (TASK-UI-028): local human + every real project agent.
      const presenceLayer = page.locator('[data-testid="presence-layer"]');
      await expect(presenceLayer).toBeVisible({ timeout: 10000 });
      await expect(presenceLayer.locator("button[data-status]").first()).toBeVisible();

      // 2. Agent panel (TASK-UI-021) toggles via button.
      const agentPanel = page.locator("#agent-panel");
      const toggleRightBtn = page.locator('[data-testid="toggle-right-panel-btn"]');
      if (!(await agentPanel.isVisible())) await toggleRightBtn.click();
      await expect(agentPanel).toBeVisible({ timeout: 5000 });

      // 3. Agent identity + status (TASK-UI-023)
      const firstAgent = page.locator("#agent-presence-list [role='radio']").first();
      await expect(firstAgent).toBeVisible();
      await expect(firstAgent.locator('[data-testid^="agent-status-"]')).toContainText(/idle/i);

      // 4. Timeline (TASK-UI-024): empty state, then real events after a run.
      const timeline = page.locator('[data-testid="agent-timeline"]');
      await expect(timeline).toContainText(/No agent activity/i);
      await page.locator("#agent-task-title").fill("create ui-maturity.txt");
      await page.locator("#agent-start-btn").click();
      await expect(timeline.locator(".timeline-item").first()).toBeVisible({ timeout: 15000 });

      // 5. Conflict center (TASK-UI-026) in the Coordination view.
      await page.locator('[data-testid="sidebar-tab-coordination"]').click();
      const conflictCenter = page.locator("#conflict-center");
      await expect(conflictCenter).toBeVisible();
      await expect(conflictCenter).toContainText(/No open conflicts|Mark Resolved/i);

      // 6. Permissions (TASK-UI-027): agent permissions manager opens from the agent panel.
      await page.locator("#agent-permissions-btn").click();
      await expect(page.locator("#permissions-manager-modal")).toBeVisible({ timeout: 5000 });
      await page.locator("#permissions-modal-close-btn").click();
      await expect(page.locator("#permissions-manager-modal")).not.toBeVisible();

      await toggleRightBtn.click();
      await expect(agentPanel).not.toBeVisible();

      // 7. Bottom dock (TASK-UI-022 & TASK-UI-025): closed in a fresh layout (as on the
      // website), opened with its title-bar toggle.
      const bottomPanel = page.locator('[data-testid="bottom-panel"]');
      await expect(bottomPanel).not.toBeVisible();
      await openBottomPanel(page);
      await expect(bottomPanel).toBeVisible();
      await page.locator('[data-testid="bottom-tab-verification"]').click();
      const verifView = page.locator('[data-testid="verification-state-view"]');
      await expect(verifView).toBeVisible();
      await expect(verifView).toContainText("Pipeline");
      await expect(verifView).toContainText("Errors");
      await expect(verifView).toContainText("Warnings");
      await expect(page.locator('[data-testid="run-verification-btn"]')).toBeVisible();

      await page.locator('[data-testid="bottom-tab-timeline"]').click();
      await expect(bottomPanel.locator(".timeline-item").first()).toBeVisible();

      await page.locator('[data-testid="close-bottom-panel-btn"]').click();
      await expect(bottomPanel).not.toBeVisible();

      // 8. Centralized shortcut registry (TASK-UI-030)
      await page.keyboard.press("Control+j");
      await expect(bottomPanel).toBeVisible({ timeout: 5000 });
      await page.keyboard.press("Control+Shift+b");
      await expect(agentPanel).toBeVisible({ timeout: 5000 });
      await page.keyboard.press("Control+b");
      await expect(page.locator("#coordination-panel")).not.toBeVisible();
      await page.keyboard.press("Control+b");
      await expect(page.locator("#coordination-panel")).toBeVisible();
    } finally {
      await close();
    }
  });
});
