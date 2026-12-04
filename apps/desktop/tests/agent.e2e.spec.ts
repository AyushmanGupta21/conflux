import { test, expect } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("agent runtime & UI", () => {
  test("starts with one general agent session; new, rename, select and close sessions", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // Switch to Agents tab
    await window.getByTestId("sidebar-tab-agents").click();

    // Verify Agent Workspace panel loaded
    await expect(window.locator("#agent-panel")).toBeVisible();
    await expect(window.locator("#agent-panel").getByRole("heading", { name: "Agents" })).toBeVisible();

    // One general session to start with: no fixed Code/QA specialists.
    const sessions = window.getByTestId("agent-session");
    await expect(sessions).toHaveCount(1);
    await expect(sessions.first()).toHaveAttribute("data-agent-name", "Agent 1");
    await expect(window.locator("#agent-panel").getByText("QA", { exact: true })).toHaveCount(0);

    // "New agent session": a second session, selected and ready for its own task.
    await window.locator("#agent-new-session-btn").click();
    await expect(sessions).toHaveCount(2);
    const second = sessions.nth(1);
    await expect(second).toHaveAttribute("data-agent-name", "Agent 2");
    await expect(second.getByRole("radio")).toHaveAttribute("aria-checked", "true");
    await expect(window.locator("#agent-task-title")).toBeFocused();

    // Rename it from its menu (Enter commits).
    await second.hover();
    await second.getByRole("button", { name: "Actions for Agent 2" }).click();
    await window.getByRole("menuitem", { name: "Rename" }).click();
    const nameInput = window.getByRole("textbox", { name: "Session name" });
    await nameInput.fill("Reviewer");
    await nameInput.press("Enter");
    await expect(second).toHaveAttribute("data-agent-name", "Reviewer");

    // Selecting switches sessions.
    await sessions.first().getByRole("radio").click();
    await expect(sessions.first().getByRole("radio")).toHaveAttribute("aria-checked", "true");

    // Close the renamed session: it leaves the list (its history stays in the app).
    await second.hover();
    await second.getByRole("button", { name: "Actions for Reviewer" }).click();
    await window.getByRole("menuitem", { name: "Close session" }).click();
    await expect(sessions).toHaveCount(1);
    await expect(sessions.first()).toHaveAttribute("data-agent-name", "Agent 1");

    // Closing the last session opens a fresh one, numbered after the highest "Agent N" name in
    // the project (closed sessions included). "Agent 2" was renamed "Reviewer", so it is free.
    await sessions.first().hover();
    await sessions.first().getByRole("button", { name: "Actions for Agent 1" }).click();
    await window.getByRole("menuitem", { name: "Close session" }).click();
    await expect(sessions).toHaveCount(1);
    await expect(sessions.first()).toHaveAttribute("data-agent-name", "Agent 2");

    await close();
  });

  test("model picker: Auto by default; a model chosen for one session stays with it and runs its tasks", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();
    await window.getByTestId("sidebar-tab-agents").click();

    const picker = window.getByTestId("model-picker");
    await expect(picker).toHaveAttribute("data-kind", "auto");
    await expect(picker).toHaveAccessibleName(/Model for this agent: Auto/);

    // Pick a specific model for Agent 1 (manual choice), from the keyboard-reachable menu.
    await picker.click();
    await expect(window.getByTestId("model-picker-menu")).toBeVisible();
    // A new session follows the global setting, which is Auto.
    await expect(window.getByTestId("model-picker-default")).toHaveAttribute("aria-checked", "true");
    await expect(window.getByTestId("model-picker-default")).toContainText("Auto");
    await window.getByTestId("model-picker-option-mock/mock-v1").click();
    await expect(window.getByTestId("model-picker-menu")).toHaveCount(0);
    await expect(picker).not.toHaveAttribute("data-kind", "auto");

    // The choice belongs to this session: a new session starts on Auto.
    await window.locator("#agent-new-session-btn").click();
    await expect(window.getByTestId("agent-session")).toHaveCount(2);
    await expect(picker).toHaveAttribute("data-kind", "auto");

    // Back on Agent 1 the manual choice is still there, also after a reload.
    await window.getByTestId("agent-session").first().getByRole("radio").click();
    await expect(picker).not.toHaveAttribute("data-kind", "auto");
    await window.reload();
    await window.getByTestId("sidebar-tab-agents").click();
    await window.getByTestId("agent-session").first().getByRole("radio").click();
    await expect(picker).not.toHaveAttribute("data-kind", "auto");
    await picker.click();
    await expect(window.getByTestId("model-picker-option-mock/mock-v1")).toHaveAttribute("aria-checked", "true");
    await window.keyboard.press("Escape");

    // A task in that session runs on the chosen model.
    await window.locator("#agent-task-title").fill("Create picked-model.txt");
    await window.locator("#agent-start-btn").click();
    await expect(async () => {
      expect(await readFile(join(projectDir, "picked-model.txt"), "utf8")).toContain("Generated by CONFLUX Agent");
    }).toPass({ timeout: 15_000 });

    await close();
  });

  test("shows agent presence status and an identity card (TASK-AGENT-020, TASK-AGENT-021)", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    await window.getByTestId("sidebar-tab-agents").click();

    // Presence: each agent pill shows a live status label next to its name.
    const generalAgentBtn = window.getByTestId("agent-session").first().getByRole("radio");
    await expect(generalAgentBtn).toContainText("Idle");
    await expect(generalAgentBtn).toHaveAttribute("data-status", "idle");

    // Identity card: expanding it reveals full agent identity fields.
    await generalAgentBtn.click();
    const identityCard = window.locator("#agent-identity-card");
    await identityCard.locator("summary").click();
    await expect(identityCard.getByText("Agent ID:", { exact: false })).toBeVisible();
    await expect(identityCard.getByText("Runtime:", { exact: false })).toBeVisible();

    await close();
  });

  test("runs an agent task that creates a file and updates the timeline", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // Switch to Agents tab
    await window.getByTestId("sidebar-tab-agents").click();

    // Fill task title to create a file
    await window.locator("#agent-task-title").fill("Create generated-file.txt");
    await window.locator("#agent-start-btn").click();

    // Wait for the timeline to reflect activity
    await expect(window.locator("#agent-timeline")).toBeVisible();

    // Wait for file to be written to disk by agent tool execution
    const generatedFilePath = join(projectDir, "generated-file.txt");
    await expect(async () => {
      const content = await readFile(generatedFilePath, "utf8");
      expect(content).toContain("Generated by CONFLUX Agent");
    }).toPass({ timeout: 10000 });

    // A follow-up in the same session: the conversation keeps the earlier task above the new one.
    await expect(window.locator("#agent-task-title")).toBeVisible({ timeout: 15_000 });
    await expect(window.locator("#agent-task-title")).toHaveAttribute("placeholder", /follow-up/);
    await window.locator("#agent-task-title").fill("Create generated-file.txt again");
    await window.locator("#agent-start-btn").click();
    const asked = window.getByTestId("agent-user-task");
    await expect(asked).toHaveCount(2);
    await expect(asked.first()).toContainText("Create generated-file.txt");
    await expect(asked.nth(1)).toContainText("Create generated-file.txt again");
    await expect(window.locator("#agent-task-title")).toBeVisible({ timeout: 15_000 });

    // Switch to Files tab and verify the file is listed in file tree
    await window.getByTestId("sidebar-tab-files").click();
    // The tree item (the conversation also links the file it created).
    await expect(window.getByRole("treeitem", { name: /generated-file\.txt/ })).toBeVisible({
      timeout: 5000,
    });

    await close();
  });

  test("shows the active file and opens the run detail view after completion (TASK-AGENT-024, TASK-AGENT-025)", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    // Writes need approval here, so the run holds on the write long enough to observe the
    // active-file indicator deterministically (the mock model otherwise finishes in milliseconds).
    await mkdir(join(projectDir, ".conflux"), { recursive: true });
    await writeFile(
      join(projectDir, ".conflux", "policy.json"),
      JSON.stringify({
        version: "1.0.0",
        updatedAt: 0,
        rules: [{ ruleId: "e2e-approval", name: "Approve writes", scope: "project", toolPattern: "write_file", effect: "ASK_USER", riskClass: "high" }],
      }),
    );
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    await window.getByTestId("sidebar-tab-agents").click();

    await window.locator("#agent-task-title").fill("Create detail-file.txt");
    await window.locator("#agent-start-btn").click();

    // Active file display should surface the file the agent is currently writing.
    await expect(window.locator("#agent-approval-card")).toBeVisible({ timeout: 15000 });
    await expect(window.locator("#agent-active-file")).toContainText("detail-file.txt", { timeout: 10000 });
    await window.locator("#agent-approve-btn").click();
    await expect(async () => {
      expect(await readFile(join(projectDir, "detail-file.txt"), "utf-8")).toContain("Generated by CONFLUX Agent");
    }).toPass({ timeout: 10000 });
    // The indicator clears once the run is over.
    await expect(window.locator("#agent-active-file")).toHaveCount(0, { timeout: 15000 });

    // Wait for the run to finish so its history entry + detail is queryable.
    await expect(window.locator("#agent-task-title")).toBeVisible({ timeout: 15000 });

    // Run detail is reachable from run history once the run has completed.
    const historySection = window.locator("#agent-run-history");
    await expect(historySection).toBeVisible({ timeout: 5000 });
    await historySection.locator("summary").click();
    await window.locator('[id^="agent-history-item-"]').first().click();

    const modal = window.locator("#agent-run-detail-modal");
    await expect(modal).toBeVisible();
    await expect(modal.getByText("Create detail-file.txt", { exact: false })).toBeVisible();
    await expect(modal.getByText("write_file", { exact: false })).toBeVisible();

    await window.locator("#agent-run-detail-close").click();
    await expect(modal).not.toBeVisible();

    await close();
  });

  test("allows redirecting an active agent run without stopping it (TASK-AGENT-028)", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    await window.getByTestId("sidebar-tab-agents").click();

    await window.locator("#agent-task-title").fill("Create redirect-file.txt");
    await window.locator("#agent-start-btn").click();

    const redirectInput = window.locator("#agent-redirect-input");
    if (await redirectInput.isVisible({ timeout: 5000 }).catch(() => false)) {
      await redirectInput.fill("Also add a comment to the file");
      await window.locator("#agent-redirect-btn").click();
      // The redirect joins the conversation as the person's own message ("… steered").
      const steered = window.getByTestId("agent-user-redirect");
      await expect(steered).toBeVisible({ timeout: 5000 });
      await expect(steered).toContainText("Also add a comment to the file");
    }

    await close();
  });

  test("allows stopping an active agent run", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // Switch to Agents tab
    await window.getByTestId("sidebar-tab-agents").click();

    // Start a task
    await window.locator("#agent-task-title").fill("Create long-run-file.txt");
    await window.locator("#agent-start-btn").click();

    // The stop button should appear while running or if clicked quickly
    const stopBtn = window.locator("#agent-stop-btn");
    if (await stopBtn.isVisible()) {
      await stopBtn.click();
      // Should return to idle task form or show stopped/cancelled
      await expect(window.locator("#agent-task-title")).toBeVisible({ timeout: 5000 });
    }

    await close();
  });
});
