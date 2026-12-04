import { test, expect } from "@playwright/test";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { ALICE, BACKEND_ENABLED, signInThroughUi, startApi, type ApiProcess } from "./helpers/backend";

/**
 * Shared projects end to end against the local backend (TASK-API-PROJECT/TASK, TASK-DB-003):
 * create a project and tasks from the desktop, see them confirmed by the server, keep
 * working while the server is down (commands queue durably, survive a restart), then
 * reconnect and converge with exactly one server row per task (database.md #147).
 */
const PORT = 4101;
// A locally spawned API can be descheduled by Windows while the Electron window has focus
// (observed event-loop stalls of 1-2 s); server round trips get generous timeouts.
const SERVER = { timeout: 90_000 };

test.describe("shared projects", () => {
  test.skip(!BACKEND_ENABLED, "requires the local backend stack (set CONFLUX_E2E_BACKEND=1)");

  let api: ApiProcess;
  test.beforeAll(async () => {
    api = await startApi(PORT);
  });
  test.afterAll(async () => {
    await api?.stop();
  });

  test("creates, syncs and survives offline + restart", async () => {
    test.setTimeout(600_000);
    const userDataDir = await createTempUserDataDir();
    const first = await launchApp([], userDataDir);
    let window = await first.app.firstWindow();
    await signInThroughUi(first.app, first.userDataDir, window, api.url, ALICE);

    await window.getByTestId("sidebar-tab-shared").click();
    await expect(window.getByTestId("shared-projects-view")).toBeVisible();
    await window.getByTestId("shared-new-project-btn").click();
    const projectName = `E2E ${Date.now()}`;
    await window.getByTestId("shared-new-project-name").fill(projectName);
    await window.getByTestId("shared-new-project-create").click();
    await expect(window.getByTestId("shared-project-name")).toHaveText(projectName, SERVER);

    // Online: a task is acknowledged by the server.
    await window.getByTestId("shared-task-input").fill("Design the order schema");
    await window.keyboard.press("Enter");
    const online = window.locator('[data-testid^="shared-task-task_"]', { hasText: "Design the order schema" });
    await expect(online).toBeVisible();
    await expect(window.getByTestId("shared-sync-badge")).toHaveText(/Synced/, SERVER);
    await expect(online.getByTestId("shared-task-pending")).toHaveCount(0, SERVER);

    // Claim it.
    await online.hover();
    await online.locator('[data-testid^="shared-task-menu-"]').click();
    await window.getByTestId("shared-task-claim").click();
    await expect(online).toHaveAttribute("data-status", "in_progress", SERVER);

    // Offline: the server goes away; work continues and is queued.
    await api.stop();
    await window.getByTestId("shared-task-input").fill("Write the offline test");
    await window.keyboard.press("Enter");
    const queued = window.locator('[data-testid^="shared-task-task_"]', { hasText: "Write the offline test" });
    await expect(queued).toBeVisible();
    await expect(queued.getByTestId("shared-task-pending")).toBeVisible();
    await first.app.close();

    // Restart while still offline: the queued command is still there.
    const second = await launchApp([], userDataDir);
    window = await second.app.firstWindow();
    await window.getByTestId("sidebar-tab-shared").click();
    await window.locator(`[data-testid^="shared-project-proj_"]`, { hasText: projectName }).click();
    const afterRestart = window.locator('[data-testid^="shared-task-task_"]', { hasText: "Write the offline test" });
    await expect(afterRestart.getByTestId("shared-task-pending")).toBeVisible({ timeout: 20_000 });

    // Server back: the outbox drains and the task is confirmed exactly once.
    api = await startApi(PORT);
    await window.getByRole("button", { name: "Sync now" }).click();
    await expect(afterRestart.getByTestId("shared-task-pending")).toHaveCount(0, SERVER);
    await expect(window.getByTestId("shared-sync-badge")).toHaveText(/Synced/, SERVER);
    await expect(window.locator('[data-testid^="shared-task-task_"]', { hasText: "Write the offline test" })).toHaveCount(1);
    await second.close();
  });
});
