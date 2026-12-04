import { test, expect } from "@playwright/test";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { ALICE, BACKEND_ENABLED, BOB, joinRealtime, signInProgrammatically, signInThroughUi, addMemberFromDialog, startApi, type ApiProcess } from "./helpers/backend";

/**
 * Two people in one shared project (TASK-COLLAB-001..007, PRESENCE-001..008).
 * Alice uses the real desktop app; Bob is a second real participant (Keycloak sign-in,
 * CONFLUX session, REST + realtime socket) so the scenario does not need two Electron
 * apps on one machine. Covers: membership from the UI, live updates both ways without
 * manual sync, presence of each other (who, which file), and recovery after a server
 * restart. Needs the local backend (CONFLUX_E2E_BACKEND=1).
 */
const PORT = 4104;
const SERVER = { timeout: 90_000 };

test.describe("multiplayer: two people in one project", () => {
  test.skip(!BACKEND_ENABLED, "requires the local backend stack (set CONFLUX_E2E_BACKEND=1)");

  let api: ApiProcess;
  test.beforeAll(async () => {
    api = await startApi(PORT);
  });
  test.afterAll(async () => {
    await api?.stop();
  });

  test("live tasks and presence both ways, and recovery after a server restart", async () => {
    test.setTimeout(600_000);
    const a = await launchApp([], await createTempUserDataDir());
    const aw = await a.app.firstWindow();
    await signInThroughUi(a.app, a.userDataDir, aw, api.url, ALICE);
    const bob = await signInProgrammatically(api.url, BOB);

    // Alice creates a project and adds Bob from the Members dialog.
    const projectName = `Room ${Date.now()}`;
    await aw.getByTestId("sidebar-tab-shared").click();
    await aw.getByTestId("shared-new-project-btn").click();
    await aw.getByTestId("shared-new-project-name").fill(projectName);
    await aw.getByTestId("shared-new-project-create").click();
    const toasts: string[] = [];
    for (let i = 0; i < 120 && !(await aw.getByTestId("shared-project-name").isVisible()); i += 1) {
      toasts.push(...(await aw.locator("[data-sonner-toast]").allInnerTexts()));
      await aw.waitForTimeout(500);
    }
    if (toasts.length) console.log("TOASTS", JSON.stringify([...new Set(toasts)]));
    await expect(aw.getByTestId("shared-project-name")).toHaveText(projectName, SERVER);
    await aw.getByTestId("shared-members-btn").click();
    await addMemberFromDialog(aw, "bob@conflux.local", { apiUrl: api.url, user: BOB });
    await aw.keyboard.press("Escape");
    await expect(aw.getByTestId("shared-live-indicator")).toHaveAttribute("data-status", "live", SERVER);

    // Bob sees the project and joins it live.
    const list = await bob.request("GET", "/projects");
    const project = (list.json.data as Array<{ project_id: string; name: string }>).find((p) => p.name === projectName)!;
    expect(project).toBeTruthy();
    const bobLive = await joinRealtime(api.url, bob, project.project_id);

    // Presence: Alice sees Bob, and which file he is in.
    bobLive.presence("src/checkout.ts");
    await expect(aw.getByTestId("presence-here-now")).toContainText("Bob", SERVER);
    await expect(aw.getByTestId("presence-here-now")).toContainText("src/checkout.ts", SERVER);
    // Bob sees Alice.
    await expect
      .poll(() => bobLive.received.some((m) => m["type"] === "presence" && JSON.stringify(m).includes("Alice")), SERVER)
      .toBe(true);

    // Bob adds a task; Alice sees it without syncing.
    const created = await bob.request(
      "POST",
      `/projects/${project.project_id}/tasks`,
      { title: "Wire up checkout", status: "ready" },
      { "idempotency-key": `op_e2e_${Date.now()}` },
    );
    expect(created.status).toBe(201);
    const alicesTask = aw.locator('[data-testid^="shared-task-task_"]', { hasText: "Wire up checkout" });
    await expect(alicesTask).toBeVisible(SERVER);

    // Alice claims it; Bob receives the event live.
    await alicesTask.hover();
    await alicesTask.locator('[data-testid^="shared-task-menu-"]').click();
    await aw.getByTestId("shared-task-claim").click();
    await expect
      .poll(() => bobLive.received.some((m) => m["type"] === "event" && m["event_type"] === "task.claimed"), SERVER)
      .toBe(true);

    // Server restarts: Alice's desktop reconnects and resumes from its cursor.
    bobLive.close();
    await api.stop();
    await expect(aw.getByTestId("shared-live-indicator")).not.toHaveAttribute("data-status", "live", SERVER);
    api = await startApi(PORT);
    await expect(aw.getByTestId("shared-live-indicator")).toHaveAttribute("data-status", "live", SERVER);
    const bobAgain = await signInProgrammatically(api.url, BOB);
    const after = await bobAgain.request(
      "POST",
      `/projects/${project.project_id}/tasks`,
      { title: "After the restart" },
      { "idempotency-key": `op_e2e2_${Date.now()}` },
    );
    expect(after.status).toBe(201);
    await expect(aw.locator('[data-testid^="shared-task-task_"]', { hasText: "After the restart" })).toBeVisible(SERVER);
    await a.close();
  });
});
