import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { ALICE, BACKEND_ENABLED, BOB, addMemberFromDialog, signInProgrammatically, signInThroughUi, startApi, type ApiProcess, type Participant } from "./helpers/backend";

/**
 * Agents of different members on one piece of work (docs/plans/multi-device-agents.md, slice 6),
 * end to end against the local backend.
 *
 * Alice uses the real desktop app with the mock model and two agent sessions (Agent 1, and
 * Agent 2 which she opens for the review). Bob is a second real member whose "device" runs two agents over REST. "Add order
 * discounts" is split into subtasks: types → API → UI, API → tests, UI + tests → review.
 *  - Alice creates the work item and most subtasks from the Team view; Bob adds the tests.
 *  - Alice's agent keeps working: it takes the types, then waits (and says for what) while Bob's
 *    API agent works on the API; dependents never start early.
 *  - Bob's API agent starts with Alice's results (summary, files) and messages Alice's agent.
 *  - Alice's agent continues with the UI once the API is done, with Bob's results and message.
 *  - Bob's test agent takes the tests; Alice's QA agent picks up the review from the Team view.
 *  - No two agents write the same file; the Team view shows the work progress live.
 *
 * Needs CONFLUX_E2E_BACKEND=1. CONFLUX_E2E_SHOTS=<dir> saves screenshots (dark and light).
 */
const PORT = 4118;
const SERVER = { timeout: 90_000 };
const SHOTS = process.env["CONFLUX_E2E_SHOTS"];
const idemHeaders = (): Record<string, string> => ({ "idempotency-key": `e2e-${randomUUID()}` });

async function setTheme(page: Page, theme: "dark" | "light"): Promise<void> {
  await page.getByTestId("activity-settings-btn").click();
  await page.getByRole("menuitem", { name: /Theme/ }).click();
  await page.getByRole("menuitemradio", { name: theme === "dark" ? /Dark/ : /Light/ }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

async function shot(page: Page, name: string, both = true): Promise<void> {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.mouse.move(-1, -1);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, `${name}-dark.png`) });
  if (!both) return;
  await setTheme(page, "light");
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, `${name}-light.png`) });
  await setTheme(page, "dark");
}

type Task = { task_id: string; title: string; status: string; parent_task_id: string | null; completed_at: string | null };
type Run = { run_id: string; task_id: string; status: string; started_at: string };

test.describe("agents of different members on one piece of work", () => {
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

  test("“Add order discounts” split across Alice's and Bob Reviewer's agents, in order, with results and messages", async () => {
    test.setTimeout(900_000);
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await writeFile(join(projectDir, "README.md"), "# Shop\n");
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "shop", gitRoot: null });

    const a = await launchApp([], userDataDir);
    const aw = await a.app.firstWindow();
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    try {
      await signInThroughUi(a.app, a.userDataDir, aw, api.url, ALICE);
      const bob: Participant = await signInProgrammatically(api.url, BOB);

      // ---- A shared project with Bob, linked to this folder from the Team view.
      const projectName = `Discounts ${Date.now()}`;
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
      const tasks = async (): Promise<Task[]> => (await bob.request("GET", route("/tasks?limit=100"))).json.data as Task[];
      const taskId = async (title: string): Promise<string> => {
        let found: Task | undefined;
        await expect.poll(async () => (found = (await tasks()).find((t) => t.title === title)) !== undefined, SERVER).toBe(true);
        return found!.task_id;
      };

      // ---- Bob's device: two agents, kept alive by heartbeats like the desktop does.
      const register = async (local: string, name: string): Promise<string> => {
        const r = await bob.request("POST", route("/agents"), { client_agent_id: local, device_id: "bob-laptop", name, role: "backend" });
        expect(r.status, JSON.stringify(r.json)).toBe(201);
        return r.json.data.agent_id as string;
      };
      const apiAgent = await register("bob-api", "API agent");
      const testAgent = await register("bob-tests", "Test agent");
      heartbeat = setInterval(() => {
        for (const id of [apiAgent, testAgent]) void bob.request("POST", route(`/agents/${id}/heartbeat`), {}).catch(() => undefined);
      }, 15_000);

      // ---- Alice creates the work item from the Team view.
      await aw.getByTestId("team-new-work-btn").click();
      await expect(aw.getByTestId("team-work-dialog")).toBeVisible();
      await aw.getByTestId("team-work-title").fill("Add order discounts");
      await aw.getByTestId("team-work-description").fill("Percent and fixed discounts on orders, shown in the cart.");
      await shot(aw, "01-new-work-item", false);
      await aw.getByTestId("team-work-create").click();
      const work = await taskId("Add order discounts");
      await expect(aw.getByTestId(`team-work-empty-${work}`)).toBeVisible(SERVER);
      expect((await tasks()).find((t) => t.task_id === work)!.status).toBe("backlog");

      const addSubtask = async (title: string, waitsOn: string[], agentLabel?: RegExp): Promise<string> => {
        await aw.getByTestId(`team-work-${work}`).hover();
        await aw.getByTestId(`team-add-subtask-${work}`).click();
        const dialog = aw.getByTestId("team-subtask-dialog");
        await expect(dialog).toBeVisible();
        await aw.getByTestId("team-subtask-title").fill(title);
        for (const id of waitsOn) await aw.getByTestId(`team-subtask-waits-${id}`).click();
        if (agentLabel) {
          await aw.getByTestId("team-subtask-agent").click();
          await aw.getByRole("option", { name: agentLabel }).click();
        }
        if (title.startsWith("Create discount.ui")) await shot(aw, "02-add-subtask-dialog", false);
        await aw.getByTestId("team-subtask-add").click();
        await expect(dialog).toBeHidden(SERVER);
        const id = await taskId(title);
        await expect(aw.getByTestId(`team-subtask-${id}`)).toBeVisible(SERVER);
        return id;
      };
      const types = await addSubtask("Create discount.types.ts", []);
      const apiTask = await addSubtask("Create discount.api.ts", [types], /API agent/);
      const ui = await addSubtask("Create discount.ui.ts", [apiTask]);
      // Bob adds the tests from his side (another member writing to the same work item).
      const added = await bob.request(
        "POST",
        route(`/tasks/${work}/subtasks`),
        { subtasks: [{ title: "Create discount.test.ts", depends_on: [apiTask], assignee_agent_id: testAgent }] },
        idemHeaders(),
      );
      expect(added.status, JSON.stringify(added.json)).toBe(201);
      const testsTask = added.json.data.subtasks[0].task_id as string;
      await expect(aw.getByTestId(`team-subtask-${testsTask}`)).toBeVisible(SERVER);
      const review = await addSubtask("Review the discount feature", [ui, testsTask]);
      await expect(aw.getByTestId(`team-work-progress-${work}`)).toHaveText("0 of 5 done", SERVER);
      await expect(aw.getByTestId(`team-subtask-${ui}`)).toHaveAttribute("data-state", "waiting");
      await expect(aw.getByTestId(`team-subtask-${ui}`)).toContainText("waiting on “Create discount.api.ts”");
      await expect(aw.getByTestId(`team-subtask-${apiTask}`)).toContainText("for Bob Reviewer's agent ‘API agent’");
      await shot(aw, "03-work-item-planned");

      // ---- Alice's agent keeps working: a first task, then the next ready ones (up to 2 more).
      await aw.getByTestId("sidebar-tab-agents").click();
      await aw.locator("#agent-task-title").fill("Check the workspace");
      await aw.locator("#agent-details-btn").click();
      await aw.locator("#agent-keep-working").click();
      await aw.locator("#agent-keep-working-max").fill("2");
      await aw.locator("#agent-start-btn").click();
      const timeline = aw.locator("#agent-timeline");
      // It takes the types, finishes them, then waits for Bob Reviewer's agent instead of going idle.
      await expect(timeline).toContainText("Create discount.types.ts (1 of up to 2)", SERVER);
      await expect(timeline).toContainText("Waiting for teammates", { timeout: 180_000 });
      await expect(timeline).toContainText("before taking “Create discount.ui.ts”");
      await expect(timeline).not.toContainText("Agent idle");
      expect(await readFile(join(projectDir, "discount.types.ts"), "utf8")).toContain("discount.types.ts");

      // ---- Bob's API agent takes the API (kept for it), with Alice's results.
      let apiStart: any = null;
      await expect
        .poll(async () => {
          const r = await bob.request("POST", route(`/agents/${apiAgent}/next-task`));
          if (r.json?.data?.task) apiStart = r.json.data;
          return apiStart?.task?.task_id ?? null;
        }, SERVER)
        .toBe(apiTask);
      expect(apiStart.work.work_item).toMatchObject({ task_id: work, title: "Add order discounts" });
      expect(apiStart.work.upstream).toHaveLength(1);
      expect(apiStart.work.upstream[0]).toMatchObject({
        task_id: types,
        status: "done",
        completed_by: { name: "Agent 1", owner_user_id: expect.any(String) },
        files: ["discount.types.ts"],
      });
      expect(apiStart.work.upstream[0].summary).toContain("Create discount.types.ts");
      // Slice 7: Alice's device uploaded the types' code before her run finished. Bob's device
      // gets it from the start response; his checkout ends up with the same bytes as Alice's.
      expect(apiStart.work.upstream[0].changeset).toMatchObject({ file_count: 1, withheld_count: 0 });
      expect((apiStart.work.changesets as Array<{ task_id: string; kind: string }>).map((c) => [c.task_id, c.kind])).toEqual([[types, "complete"]]);
      const typesChangeset = (await bob.request("GET", route(`/changesets/${apiStart.work.changesets[0].changeset_id as string}`))).json.data;
      const typesOnAlice = await readFile(join(projectDir, "discount.types.ts"));
      expect(typesChangeset.files).toEqual([expect.objectContaining({ path: "discount.types.ts", op: "create", after_text: typesOnAlice.toString("utf8") })]);
      const bobCheckout = await createProjectDir();
      await writeFile(join(bobCheckout, "discount.types.ts"), typesChangeset.files[0].after_text as string);
      expect((await readFile(join(bobCheckout, "discount.types.ts"))).equals(typesOnAlice), "byte-equal on Bob's checkout").toBe(true);
      const apiRun = apiStart.run.run_id as string;
      expect((await bob.request("POST", route("/claims"), { agent_id: apiAgent, run_id: apiRun, resource_type: "file", resource_key: "discount.api.ts" })).status).toBe(201);
      // The Team view shows Bob Reviewer's agent on the API; Alice's agent is waiting.
      await aw.getByTestId("sidebar-tab-team").click();
      await expect(aw.getByTestId(`team-subtask-${apiTask}`)).toContainText("Bob Reviewer's agent ‘API agent’ is on it", SERVER);
      await expect(aw.getByTestId(`team-work-progress-${work}`)).toHaveText("1 of 5 done", SERVER);

      // Bob Reviewer's agent tells Alice's agent what the API looks like.
      const agents = (await bob.request("GET", route("/agents"))).json.data as Array<{ agent_id: string; name: string; owner: { user_id: string }; status: string }>;
      const general = agents.find((x) => x.name === "Agent 1" && x.owner.user_id !== bob.userId)!;
      expect(general.status).toBe("waiting");
      const msg = await bob.request(
        "POST",
        route("/messages"),
        { from_agent_id: apiAgent, to_agent_id: general.agent_id, message_type: "dependency_notice", body: "POST /orders/:id/discount returns { total }." },
        idemHeaders(),
      );
      expect(msg.status, JSON.stringify(msg.json)).toBe(201);
      const messageId = msg.json.data.message_id as string;
      // Everyone sees it under the work item.
      const messageRow = aw.getByTestId(`team-message-${messageId}`);
      await expect(messageRow).toBeVisible(SERVER);
      await expect(messageRow).toContainText("Bob Reviewer's agent ‘API agent’ → Your agent ‘Agent 1’");
      await expect(messageRow).toContainText("POST /orders/:id/discount returns { total }.");
      await shot(aw, "04-api-in-progress-message");

      // The UI does not start before the API is done.
      expect((await tasks()).find((t) => t.task_id === ui)!.status).toBe("ready");
      // Bob's device shares the API's code BEFORE it finishes the run (the finish wakes Alice's agent).
      const apiCode = "export function applyDiscount(total: number, percent: number): number {\r\n  return Math.max(0, total * (1 - percent / 100));\r\n}\r\n";
      const shared = await bob.request("POST", route(`/agent-runs/${apiRun}/changeset`), { kind: "complete", files: [{ path: "discount.api.ts", op: "create", after_text: apiCode }] }, idemHeaders());
      expect(shared.status, JSON.stringify(shared.json)).toBe(201);
      const fin = await bob.request("POST", route(`/agent-runs/${apiRun}/finish`), { outcome: "completed", summary: "Added POST /orders/:id/discount; it returns the new total." });
      expect(fin.status).toBe(200);

      // ---- Alice's agent continues with the UI, with Bob's results and message.
      await aw.getByTestId("sidebar-tab-agents").click();
      await expect(timeline).toContainText("Create discount.ui.ts (2 of up to 2)", { timeout: 120_000 });
      await expect(timeline).toContainText("Teammates' results");
      await expect(timeline).toContainText("“Create discount.api.ts” by Bob Reviewer's agent \"API agent\" · discount.api.ts");
      await expect(timeline).toContainText("Message from Bob Reviewer's agent \"API agent\"");
      await expect(timeline).toContainText("POST /orders/:id/discount returns { total }.");
      // Bob's code is on Alice's disk, byte for byte, before her agent's first turn on the UI.
      await expect(timeline).toContainText("Changes from Bob Reviewer's agent \"API agent\"");
      await expect(timeline).toContainText("discount.api.ts · applied");
      expect((await readFile(join(projectDir, "discount.api.ts"))).equals(Buffer.from(apiCode, "utf8")), "byte-equal on Alice's checkout").toBe(true);
      await expect(timeline).toContainText("Agent idle", { timeout: 180_000 });
      await shot(aw, "05-ui-run-with-teammates-results");
      expect(await readFile(join(projectDir, "discount.ui.ts"), "utf8")).toContain("discount.ui.ts");
      // The direct message was delivered (once) to Alice's agent.
      const thread = (await bob.request("GET", route(`/messages?work_task_id=${work}`))).json.data as Array<{ message_id: string; delivered_at: string | null }>;
      expect(thread.find((m) => m.message_id === messageId)!.delivered_at).not.toBeNull();

      // ---- Bob's test agent takes the tests (kept for it).
      const testStart = (await bob.request("POST", route(`/agents/${testAgent}/next-task`))).json.data;
      expect(testStart.task.task_id).toBe(testsTask);
      expect((testStart.work.upstream as Array<{ task_id: string }>).map((u) => u.task_id)).toEqual([apiTask]);
      expect((await bob.request("POST", route("/claims"), { agent_id: testAgent, run_id: testStart.run.run_id, resource_type: "file", resource_key: "discount.test.ts" })).status).toBe(201);
      expect((await bob.request("POST", route(`/agent-runs/${testStart.run.run_id}/finish`), { outcome: "completed", summary: "Discount API tests." })).status).toBe(200);

      // ---- Alice opens a second agent session, which picks the review up from the Team view.
      await aw.getByTestId("sidebar-tab-agents").click();
      await aw.locator("#agent-new-session-btn").click();
      await expect(aw.getByTestId("agent-session")).toHaveCount(2);
      await aw.getByTestId("sidebar-tab-team").click();
      const reviewRow = aw.getByTestId(`team-subtask-${review}`);
      await expect(reviewRow).toHaveAttribute("data-state", "ready", SERVER);
      await reviewRow.hover();
      await aw.getByTestId(`team-pickup-${review}`).click();
      await aw.getByTestId(`team-pickup-${review}-menu`).getByRole("menuitem", { name: /Agent 2/ }).click();
      await expect(aw.getByTestId("agent-active-task")).toContainText("Review the discount feature", SERVER);
      await expect(timeline).toContainText("Run completed", SERVER);
      await aw.getByTestId("sidebar-tab-team").click();
      await expect(aw.getByTestId(`team-work-progress-${work}`)).toHaveText("All 5 done", SERVER);
      // Finished work collapses; open it for the picture.
      await aw.getByTestId(`team-work-${work}`).click();
      await expect(aw.getByTestId(`team-subtask-${review}`)).toContainText("done · Your agent ‘Agent 2’");
      await shot(aw, "06-work-item-done");

      // ---- Order: every subtask started only after what it waits on was done.
      const all = await tasks();
      const byId = new Map(all.map((t) => [t.task_id, t]));
      expect([types, apiTask, ui, testsTask, review].every((id) => byId.get(id)!.status === "done")).toBe(true);
      const startedAt = async (id: string): Promise<number> => {
        const runs = (await bob.request("GET", route(`/agent-runs?task_id=${id}`))).json.data as Run[];
        return Math.min(...runs.map((r) => Date.parse(r.started_at)));
      };
      const doneAt = (id: string): number => Date.parse(byId.get(id)!.completed_at!);
      for (const [task, waitsOn] of [
        [apiTask, [types]],
        [ui, [apiTask]],
        [testsTask, [apiTask]],
        [review, [ui, testsTask]],
      ] as const) {
        for (const upstream of waitsOn) expect(await startedAt(task), `${task} after ${upstream}`).toBeGreaterThanOrEqual(doneAt(upstream));
      }
      // Push-based coordination: Alice's waiting agent took the UI as soon as Bob's API run was
      // done (server timestamps). Polling every 5 s used to leave up to 5 s between them.
      const uiLatency = (await startedAt(ui)) - doneAt(apiTask);
      console.log(`[sharedWork] UI run started ${uiLatency} ms after the API was done`);
      expect(uiLatency, `UI started ${uiLatency} ms after the API was done`).toBeLessThan(2_000);

      // ---- No two agents wrote the same file: a last subtask that waits on all of them lists
      // each one's files (what its run claimed).
      const notes = await bob.request(
        "POST",
        route(`/tasks/${work}/subtasks`),
        { subtasks: [{ title: "Write the release notes", depends_on: [types, apiTask, ui, testsTask], assignee_agent_id: apiAgent }] },
        idemHeaders(),
      );
      expect(notes.status).toBe(201);
      const last = (await bob.request("POST", route(`/agents/${apiAgent}/next-task`))).json.data;
      const files = (last.work.upstream as Array<{ task_id: string; files: string[] }>).map((u) => [u.task_id, u.files] as const);
      expect(new Map(files)).toEqual(
        new Map([
          [types, ["discount.types.ts"]],
          [apiTask, ["discount.api.ts"]],
          [ui, ["discount.ui.ts"]],
          [testsTask, ["discount.test.ts"]],
        ]),
      );
      const flat = files.flatMap(([, f]) => f.map((x) => x.toLowerCase()));
      expect(new Set(flat).size).toBe(flat.length);
      await bob.request("POST", route(`/agent-runs/${last.run.run_id}/finish`), { outcome: "completed" });
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      await a.close();
    }
  });
});
