/**
 * Sessions home (docs/research/design-plan.md, phase B): the card grid over the editor group.
 * Opens with a folder that has no file tab; New session with a task → its card appears, works
 * (held on an approval so the state is observable) and finishes; rename, search and close from
 * the card.
 */
import { test, expect } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { openCommandPalette } from "./helpers/palette";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("sessions home", () => {
  test("open, new session with a task, live status, rename, search and close", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await writeFile(join(projectDir, "README.md"), "# Sessions\n");
    // Writes need approval, so the run holds long enough to see it on the card (the mock model
    // otherwise finishes in milliseconds).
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

    // No file tab is open: the folder opens on the Sessions home.
    const home = window.getByTestId("sessions-home");
    await expect(home).toBeVisible({ timeout: 20_000 });
    await expect(window.getByTestId("sidebar-tab-sessions")).toHaveAttribute("aria-selected", "true");
    await expect(home.getByRole("heading", { name: "Sessions" })).toBeVisible();

    const cards = home.getByTestId("sessions-card");
    const agent1 = home.locator('[data-testid="sessions-card"][data-title="Agent 1"]');
    await expect(agent1).toHaveCount(1, { timeout: 15_000 });
    await expect(agent1).toHaveAttribute("data-status", "idle");
    await expect(agent1.getByTestId("sessions-card-status")).toHaveText("Idle");
    await expect(agent1.getByTestId("sessions-card-model")).toHaveText("Auto", { timeout: 15_000 });

    // Escape hides it; the activity bar and the palette bring it back.
    await home.getByTestId("sessions-search").focus();
    await window.keyboard.press("Escape");
    await expect(home).toHaveCount(0);
    await window.getByTestId("sidebar-tab-sessions").click();
    await expect(window.getByTestId("sessions-home")).toBeVisible();
    await window.getByTestId("sessions-close").click();
    await expect(window.getByTestId("sessions-home")).toHaveCount(0);
    await openCommandPalette(window);
    await window.locator("#quick-open-input").fill(">Show Sessions");
    const command = window.locator("[data-testid='command-view.showSessions']");
    await expect(command).toContainText("View: Show Sessions");
    await command.click();
    await expect(window.getByTestId("sessions-home")).toBeVisible();

    // New session with a task: a second card appears, works (held on the approval), then is idle.
    await home.getByTestId("sessions-new-btn").click();
    const dialog = window.getByTestId("sessions-new-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("sessions-new-task")).toBeFocused();
    await dialog.getByTestId("sessions-new-task").fill("Create hello.txt");
    await dialog.getByTestId("sessions-new-start").click();
    await expect(dialog).toHaveCount(0, { timeout: 15_000 });

    await expect(cards).toHaveCount(2, { timeout: 15_000 });
    const agent2 = home.locator('[data-testid="sessions-card"][data-title="Agent 2"]');
    await expect(agent2.getByTestId("sessions-card-task")).toHaveText("Create hello.txt");
    await expect(agent2).toHaveAttribute("data-status", /^(working|approval)$/, { timeout: 15_000 });
    await expect(agent2).toHaveAttribute("data-status", "approval", { timeout: 15_000 });
    await expect(agent2.getByTestId("sessions-card-status")).toHaveText("Needs approval");

    // Opening the card selects that session in the Agents panel, where the approval is answered.
    await agent2.getByTestId("sessions-card-open").click();
    await expect(window.locator("#agent-panel")).toBeVisible();
    await expect(window.locator('[data-testid="agent-session"][data-agent-name="Agent 2"]').getByRole("radio")).toHaveAttribute("aria-checked", "true");
    await window.locator("#agent-approve-btn").click();
    await expect(async () => {
      expect(await readFile(join(projectDir, "hello.txt"), "utf8")).toContain("Generated by CONFLUX Agent");
    }).toPass({ timeout: 20_000 });
    await expect(agent2).toHaveAttribute("data-status", "idle", { timeout: 20_000 });
    await expect(agent2.getByTestId("sessions-card-files")).toContainText("hello.txt");
    // The Sessions home stayed open beside the Agents panel; the card kept its place in the grid.
    await expect(home).toBeVisible();

    // Rename from the card's menu.
    await agent2.hover();
    await agent2.getByRole("button", { name: "Session actions for Agent 2" }).click();
    await window.getByRole("menuitem", { name: "Rename" }).click();
    const renameInput = window.getByTestId("sessions-rename-input");
    await expect(renameInput).toBeFocused();
    await renameInput.fill("Greeter");
    await renameInput.press("Enter");
    const greeter = home.locator('[data-testid="sessions-card"][data-title="Greeter"]');
    await expect(greeter).toHaveCount(1, { timeout: 10_000 });
    // The same session, renamed in the Agents panel too.
    await expect(window.locator('[data-testid="agent-session"][data-agent-name="Greeter"]')).toHaveCount(1);

    // Search filters by title and task.
    const search = home.getByTestId("sessions-search");
    await search.fill("hello");
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toHaveAttribute("data-title", "Greeter");
    await search.fill("no such session");
    await expect(cards).toHaveCount(0);
    await expect(home.getByTestId("sessions-no-match")).toBeVisible();
    await search.fill("");
    await expect(cards).toHaveCount(2);

    // Keyboard: the grid is navigable with the arrow keys.
    await home.locator('[data-testid="sessions-card"]').first().getByTestId("sessions-card-open").focus();
    await window.keyboard.press("End");
    await expect(home.locator('[data-testid="sessions-card"]').last().getByTestId("sessions-card-open")).toBeFocused();

    // Close from the menu (confirmed): the card leaves the grid.
    await greeter.hover();
    await greeter.getByRole("button", { name: "Session actions for Greeter" }).click();
    await window.getByRole("menuitem", { name: "Close session" }).click();
    await expect(window.getByTestId("sessions-close-dialog")).toBeVisible();
    await window.getByTestId("sessions-close-confirm").click();
    await expect(greeter).toHaveCount(0, { timeout: 10_000 });
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toHaveAttribute("data-title", "Agent 1");

    // Opening a file shows the editor again.
    await window.getByTestId("sidebar-tab-files").click();
    await window.getByRole("button", { name: /README\.md/ }).click();
    await expect(window.getByTestId("sessions-home")).toHaveCount(0);

    await close();
  });
});
