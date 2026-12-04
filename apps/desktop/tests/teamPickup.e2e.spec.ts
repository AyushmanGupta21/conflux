import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { ALICE, BACKEND_ENABLED, BOB, addMemberFromDialog, signInProgrammatically, signInThroughUi, startApi, type ApiProcess } from "./helpers/backend";

/**
 * Keep working + handoff (docs/plans/multi-device-agents.md, slice 4), end to end against the
 * local backend.
 *
 * Alice uses the real desktop app with the mock model; Bob is a second real member driving his
 * "device" over REST. Bob's agent hands a task off with a note; Alice picks it up from the Team
 * view with one of her agents and it completes on the server. Then Alice starts a run with
 * "When done, take the next ready task": her agent takes the ready task, which unblocks the
 * next one, takes that too, and goes idle when nothing is ready.
 *
 * Needs CONFLUX_E2E_BACKEND=1. CONFLUX_E2E_SHOTS=<dir> saves screenshots (dark and light).
 */
const PORT = 4116;
const SERVER = { timeout: 90_000 };
const SHOTS = process.env["CONFLUX_E2E_SHOTS"];
const idemHeaders = (): Record<string, string> => ({ "idempotency-key": `e2e-${randomUUID()}` });

async function shot(page: Page, name: string, both = true): Promise<void> {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, `${name}-dark.png`) });
  if (!both) return;
  await setTheme(page, "light");
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, `${name}-light.png`) });
  await setTheme(page, "dark");
}

async function setTheme(page: Page, theme: "dark" | "light"): Promise<void> {
  await page.getByTestId("activity-settings-btn").click();
  await page.getByRole("menuitem", { name: /Theme/ }).click();
  await page.getByRole("menuitemradio", { name: theme === "dark" ? /Dark/ : /Light/ }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

test.describe("keep working and handoff pickup across devices", () => {
  test.skip(!BACKEND_ENABLED, "requires the local backend stack (set CONFLUX_E2E_BACKEND=1)");

  let api: ApiProcess;
  test.beforeAll(async () => {
    api = await startApi(PORT);
  });
  test.afterAll(async () => {
    await api?.stop();
    await cleanupProjectDirs();
  });
  test.beforeEach(() => resetProjectDirs());

  test("Alice picks up Bob's handed-off task from the Team view; keep working takes the next ready tasks", async () => {
    test.setTimeout(600_000);
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await mkdir(join(projectDir, "src"), { recursive: true });
    await writeFile(join(projectDir, "src", "orders.ts"), "export const orders = [];\n");
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "orders", gitRoot: null });

    const a = await launchApp([], userDataDir);
    const aw = await a.app.firstWindow();
    try {
      await signInThroughUi(a.app, a.userDataDir, aw, api.url, ALICE);
      const bob = await signInProgrammatically(api.url, BOB);

      // ---- A shared project with Bob as a member, linked to this folder from the Team view.
      const projectName = `Pickup ${Date.now()}`;
      await aw.getByTestId("sidebar-tab-shared").click();
      await aw.getByTestId("shared-new-project-btn").click();
      await aw.getByTestId("shared-new-project-name").fill(projectName);
      await aw.getByTestId("shared-new-project-create").click();
      await expect(aw.getByTestId("shared-project-name")).toHaveText(projectName, SERVER);
      await aw.getByTestId("shared-members-btn").click();
      await addMemberFromDialog(aw, "bob@conflux.local", { apiUrl: api.url, user: BOB });
      await aw.keyboard.press("Escape");
      await aw.getByTestId("sidebar-tab-team").click();
      await aw.getByTestId("team-link-suggested").click();
      await expect(aw.getByTestId("team-empty")).toBeVisible(SERVER);
      await expect(aw.getByTestId("team-connection")).toHaveAttribute("data-status", "live", SERVER);

      const projects = (await bob.request("GET", "/projects")).json.data as Array<{ project_id: string; name: string }>;
      const projectId = projects.find((p) => p.name === projectName)!.project_id;
      const route = (suffix: string): string => `/projects/${projectId}${suffix}`;

      // ---- Bob's device: his agent works on a task, reports progress, then hands it off.
      const reg = await bob.request("POST", route("/agents"), { client_agent_id: "bob-agent-1", device_id: "bob-laptop", name: "Refactor API", role: "backend" });
      expect(reg.status, JSON.stringify(reg.json)).toBe(201);
      const refactor = reg.json.data.agent_id as string;
      const started = await bob.request("POST", route("/agent-runs"), { agent_id: refactor, title: "Validate the order requests" });
      expect(started.status, JSON.stringify(started.json)).toBe(201);
      const bobRun = started.json.data.run.run_id as string;
      const handedTask = started.json.data.task.task_id as string;
      await bob.request("POST", route(`/agents/${refactor}/heartbeat`), { status: "working", progress_note: "Router split into modules." });
      const finished = await bob.request("POST", route(`/agent-runs/${bobRun}/finish`), {
        outcome: "handoff",
        handoff_note: "Router split; request validation is still missing.",
      });
      expect(finished.status, JSON.stringify(finished.json)).toBe(200);

      // ---- Alice sees the handoff and picks it up with one of her agents.
      // Alice opens a second agent session on her device: either session can take it.
      // A linked folder opens the right bar on its Team tab; the Agents activity shows the Agent tab.
      await aw.getByTestId("sidebar-tab-agents").click();
      await aw.locator("#agent-new-session-btn").click();
      await expect(aw.getByTestId("agent-session")).toHaveCount(2);
      const handoff = aw.getByTestId(`team-handoff-${bobRun}`);
      await expect(handoff).toBeVisible(SERVER);
      await expect(handoff).toContainText("Validate the order requests");
      await handoff.hover();
      const pickUp = aw.getByTestId(`team-pickup-${bobRun}`);
      await expect(pickUp).toBeVisible();
      await shot(aw, "01-handoff-pick-up-hover", false);
      await pickUp.click();
      const menu = aw.getByTestId(`team-pickup-${bobRun}-menu`);
      await expect(menu).toBeVisible();
      await expect(menu).toContainText("Agent 1");
      await expect(menu).toContainText("Agent 2");
      await shot(aw, "02-pick-up-menu", false);
      await menu.getByRole("menuitem", { name: /Agent 1/ }).click();

      // The run starts on the shared task and shows in the Agents panel; the mock agent completes it.
      await expect(aw.getByTestId("agent-active-task")).toContainText("Validate the order requests", SERVER);
      const timeline = aw.locator("#agent-timeline");
      await expect(timeline).toContainText("Run completed", SERVER);
      await shot(aw, "03-picked-up-run-completed");
      // On the server: the task is done by Alice's agent, continuing Bob's run (its note carried over).
      await expect
        .poll(async () => {
          const runs = (await bob.request("GET", route(`/agent-runs?task_id=${handedTask}`))).json.data as Array<{ status: string; continues_run_id: string | null }>;
          return runs.some((r) => r.status === "completed" && r.continues_run_id === bobRun);
        }, SERVER)
        .toBe(true);
      const task = (await bob.request("GET", route(`/tasks/${handedTask}`))).json.data as { status: string };
      expect(task.status).toBe("done");
      // The handoff is no longer waiting for pickup.
      await aw.getByTestId("sidebar-tab-team").click();
      await expect(aw.getByTestId(`team-handoff-${bobRun}`)).toHaveCount(0, SERVER);
      // Alice's own agent row opens its run in the Agents panel.
      const myAgentRow = aw.locator('[data-testid^="team-agent-"][data-state]').filter({ hasText: "Agent 1" });
      await expect(myAgentRow).toBeVisible(SERVER);
      await myAgentRow.hover();
      const openRun = myAgentRow.locator('[data-testid^="team-open-run-"]');
      await expect(openRun).toBeVisible();
      await openRun.click();
      await expect(aw.getByTestId("agent-panel")).toBeVisible();

      // ---- Keep working: two ready tasks, the second waits on the first.
      const createTask = async (title: string, priority: string): Promise<string> => {
        const r = await bob.request("POST", route("/tasks"), { title, status: "ready", priority }, idemHeaders());
        expect(r.status, JSON.stringify(r.json)).toBe(201);
        return r.json.data.task_id as string;
      };
      const review = await createTask("Review the changelog", "medium");
      const polish = await createTask("Polish the release notes", "urgent");
      const dep = await bob.request("POST", route("/dependencies"), { source_task_id: polish, target_task_id: review });
      expect(dep.status, JSON.stringify(dep.json)).toBe(201);
      await aw.getByTestId("sidebar-tab-team").click();
      await expect(aw.getByTestId(`team-ready-${review}`)).toBeVisible(SERVER);
      await expect(aw.getByTestId(`team-blocked-${polish}`)).toBeVisible(SERVER);
      // The ready row offers Pick up too.
      await aw.getByTestId(`team-ready-${review}`).hover();
      await expect(aw.getByTestId(`team-pickup-${review}`)).toBeVisible();
      await shot(aw, "04-ready-and-blocked");

      await aw.getByTestId("sidebar-tab-agents").click();
      await aw.locator("#agent-task-title").fill("Check the docs build");
      await aw.locator("#agent-details-btn").click();
      const keepWorking = aw.locator("#agent-keep-working");
      await expect(keepWorking).toBeEnabled();
      await keepWorking.click();
      await expect(keepWorking).toHaveAttribute("data-state", "checked");
      await expect(aw.locator("#agent-keep-working-max")).toHaveValue("5");
      await aw.locator("#agent-keep-working-max").fill("0");
      await expect(aw.getByTestId("agent-keep-working")).toContainText("Choose between 1 and 20 tasks.");
      await aw.locator("#agent-keep-working-max").fill("3");
      await shot(aw, "05-composer-keep-working");
      await aw.locator("#agent-start-btn").click();

      // The agent finishes, takes "Review the changelog", which unblocks "Polish the release notes",
      // takes that too, and goes idle when nothing is ready.
      await expect(timeline).toContainText("Agent idle", { timeout: 180_000 });
      await expect(timeline).toContainText("Took the next ready task");
      await expect(timeline).toContainText("Review the changelog (1 of up to 3)");
      await expect(timeline).toContainText("Polish the release notes (2 of up to 3)");
      await expect(timeline).toContainText("No task in the shared project is ready");
      await expect(aw.getByTestId("agent-active-task")).toContainText("Polish the release notes");
      await expect(aw.getByTestId("agent-active-keep-working")).toContainText("task 2 of up to 3 taken from the team");
      await expect(aw.locator("#agent-task-title")).toBeVisible();
      await shot(aw, "06-keep-working-chain-idle");
      for (const id of [review, polish]) {
        const t = (await bob.request("GET", route(`/tasks/${id}`))).json.data as { status: string };
        expect(t.status, id).toBe("done");
      }
    } finally {
      await a.close();
    }
  });
});
