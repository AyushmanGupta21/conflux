/**
 * Agents map (docs/research/design-plan.md, phase E): the pan/zoom canvas over the editor group.
 * Local only (signed out): the project and this device's sessions. A new session with a task
 * appears as a node with live status (held on an approval so it is observable); the nodes are
 * reached with the keyboard and Enter opens the session's conversation; zoom and fit work from
 * the keys and the buttons.
 */
import { test, expect } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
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

test.describe("agents map", () => {
  test("local session node, live status, keyboard open, zoom and fit", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await writeFile(join(projectDir, "README.md"), "# Map\n");
    // Writes need approval, so the new session's run holds long enough to see its status.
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
    await expect(window.getByTestId("sessions-home")).toBeVisible({ timeout: 20_000 });

    // The activity bar opens the map in place of the Sessions home.
    await window.getByTestId("sidebar-tab-agents-map").click();
    const map = window.getByTestId("agents-map");
    await expect(map).toBeVisible();
    await expect(window.getByTestId("sessions-home")).toHaveCount(0);
    await expect(window.getByTestId("sidebar-tab-agents-map")).toHaveAttribute("aria-selected", "true");
    await expect(window.getByTestId("sidebar-tab-sessions")).toHaveAttribute("aria-selected", "false");
    await expect(map.getByRole("heading", { name: "Agents map" })).toBeVisible();

    // Signed out: local only, the project and this device's session.
    await expect(map.getByTestId("agents-map-connection")).toHaveAttribute("data-status", "signed_out");
    await expect(map.getByTestId("agents-map-local-only")).toBeVisible();
    const project = map.locator('[data-testid="agents-map-node"][data-kind="project"]');
    await expect(project).toHaveCount(1, { timeout: 15_000 });
    await expect(project).toHaveAttribute("data-title", basename(projectDir));
    const agent1 = map.locator('[data-testid="agents-map-node"][data-title="Agent 1"]');
    await expect(agent1).toHaveCount(1, { timeout: 15_000 });
    await expect(agent1).toHaveAttribute("data-kind", "agent");
    await expect(agent1).toHaveAttribute("data-status", "idle");
    await expect(agent1.getByTestId("agents-map-node-status")).toHaveText("Idle");
    await expect(agent1.getByTestId("agents-map-node-model")).toHaveText("Auto", { timeout: 15_000 });
    // A tree edge from the project to the session.
    const key1 = await agent1.getAttribute("data-node-key");
    await expect(map.locator(`path[data-edge="tree:${key1}"]`)).toHaveCount(1);

    // New session with a task: its node appears beside Agent 1, works and waits for approval.
    await map.getByTestId("agents-map-new-btn").click();
    const dialog = window.getByTestId("sessions-new-dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByTestId("sessions-new-task").fill("Create hello.txt");
    await dialog.getByTestId("sessions-new-start").click();
    await expect(dialog).toHaveCount(0, { timeout: 15_000 });
    const agent2 = map.locator('[data-testid="agents-map-node"][data-title="Agent 2"]');
    await expect(agent2).toHaveCount(1, { timeout: 15_000 });
    await expect(agent2).toHaveAttribute("data-status", "approval", { timeout: 15_000 });
    await expect(agent2.getByTestId("agents-map-node-status")).toHaveText("Needs approval");
    await expect(agent2.getByTestId("agents-map-node-activity")).toHaveText("Approve write_file");
    // Sessions keep their order: Agent 2 sits below Agent 1.
    const box1 = await agent1.boundingBox();
    expect(box1 && (await agent2.boundingBox())!.y > box1.y).toBeTruthy();

    // Keyboard: from the project, Right goes to its first session, Down to the next; Enter opens it.
    await project.focus();
    await window.keyboard.press("ArrowRight");
    await expect(agent1).toBeFocused();
    await window.keyboard.press("ArrowDown");
    await expect(agent2).toBeFocused();
    await window.keyboard.press("ArrowLeft");
    await expect(project).toBeFocused();
    await window.keyboard.press("ArrowRight");
    await window.keyboard.press("ArrowDown");
    await expect(agent2).toBeFocused();
    await window.keyboard.press("Enter");
    await expect(window.locator("#agent-panel")).toBeVisible();
    await expect(window.locator('[data-testid="agent-session"][data-agent-name="Agent 2"]').getByRole("radio")).toHaveAttribute("aria-checked", "true");
    // The map stays open beside the conversation; approving there finishes the run on the map.
    await expect(map).toBeVisible();
    // A status change never moves a node.
    const box2 = await agent2.boundingBox();
    await window.locator("#agent-approve-btn").click();
    await expect(async () => {
      expect(await readFile(join(projectDir, "hello.txt"), "utf8")).toContain("Generated by CONFLUX Agent");
    }).toPass({ timeout: 20_000 });
    await expect(agent2).toHaveAttribute("data-status", "idle", { timeout: 20_000 });
    expect((await agent2.boundingBox())?.y).toBe(box2?.y);

    // Zoom: + and - on a node, the buttons, 0 fits again.
    const canvas = map.getByTestId("agents-map-canvas");
    const level = map.getByTestId("agents-map-zoom-level");
    await agent1.focus();
    await window.keyboard.press("0");
    const fitted = await level.textContent();
    await window.keyboard.press("+");
    await expect(level).not.toHaveText(fitted ?? "");
    await window.keyboard.press("0");
    await expect(level).toHaveText(fitted ?? "");
    await map.getByTestId("agents-map-zoom-out").click();
    await expect(level).not.toHaveText(fitted ?? "");
    const zoomedOut = Number(await canvas.getAttribute("data-zoom"));
    await map.getByTestId("agents-map-zoom-in").click();
    await map.getByTestId("agents-map-zoom-in").click();
    expect(Number(await canvas.getAttribute("data-zoom"))).toBeGreaterThan(zoomedOut);
    await map.getByTestId("agents-map-fit").click();
    await expect(level).toHaveText(fitted ?? "");

    // Escape closes it; the palette brings it back.
    await agent1.focus();
    await window.keyboard.press("Escape");
    await expect(map).toHaveCount(0);
    await openCommandPalette(window);
    await window.locator("#quick-open-input").fill(">Show Agents Map");
    const command = window.locator("[data-testid='command-view.showAgentsMap']");
    await expect(command).toContainText("View: Show Agents Map");
    await command.click();
    await expect(window.getByTestId("agents-map")).toBeVisible();
    await expect(window.getByTestId("agents-map").locator('[data-testid="agents-map-node"][data-kind="agent"]')).toHaveCount(2);

    // Opening a file shows the editor again.
    await window.getByTestId("sidebar-tab-files").click();
    await window.getByRole("button", { name: /README\.md/ }).click();
    await expect(window.getByTestId("agents-map")).toHaveCount(0);

    await close();
  });
});
