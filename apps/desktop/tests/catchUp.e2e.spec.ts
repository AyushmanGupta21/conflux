import { test, expect, type Page } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempUserDataDir, launchApp, type LaunchedApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { ALICE, BACKEND_ENABLED, BOB, addMemberFromDialog, signInProgrammatically, signInThroughUi, startApi, type ApiProcess, type Participant } from "./helpers/backend";

/**
 * Catch-up on return (docs/plans/multi-device-agents.md, slice 7): Alice's agent finishes work
 * while Bob's app is closed. When Bob launches, one notice says what his teammates' agents
 * finished while he was away; "Catch up" applies it, and both checkouts are byte-equal. The
 * Team view's Catch up button is then disabled (nothing missed).
 *
 * Needs CONFLUX_E2E_BACKEND=1. CONFLUX_E2E_SHOTS=<dir> saves screenshots.
 */
const PORT = 4124;
const SERVER = { timeout: 90_000 };
const SHOTS = process.env["CONFLUX_E2E_SHOTS"];

const SEED: Record<string, string> = { "README.md": "# Shop\n", "notes.ts": "// notes\n" };

type Device = { name: "alice" | "bob"; launched: LaunchedApp; page: Page; dir: string; dataDir: string; env: Record<string, string> };

test.describe("catch-up on return (two app instances)", () => {
  test.skip(!BACKEND_ENABLED, "requires the local backend stack (set CONFLUX_E2E_BACKEND=1)");
  test.use({ actionTimeout: 30_000 });

  let api: ApiProcess;
  test.beforeAll(async () => {
    api = await startApi(PORT);
  });
  test.afterAll(async () => {
    await api?.stop();
    await cleanupProjectDirs();
  });
  test.beforeEach(() => resetProjectDirs());

  test("work a teammate's agent finished while the app was closed is offered on launch and caught up", async () => {
    test.setTimeout(900_000);
    const open: LaunchedApp[] = [];
    const launch = async (name: "alice" | "bob"): Promise<Device> => {
      const dataDir = await createTempUserDataDir();
      const dir = await createProjectDir();
      for (const [path, content] of Object.entries(SEED)) await writeFile(join(dir, path), content);
      await seedWorkspaceInDb(dataDir, { localPath: dir, workspaceName: "shop", gitRoot: null });
      const env = { CONFLUX_E2E_INSTANCE: `catchup${name}` };
      const launched = await launchApp([], dataDir, env);
      open.push(launched);
      return { name, launched, page: await launched.app.firstWindow(), dir, dataDir, env };
    };
    try {
      const alice = await launch("alice");
      const bob = await launch("bob");
      const ap = alice.page;
      const bp = bob.page;
      await signInThroughUi(alice.launched.app, alice.launched.userDataDir, ap, api.url, ALICE, alice.env);
      await signInThroughUi(bob.launched.app, bob.launched.userDataDir, bp, api.url, BOB, bob.env);
      const observer: Participant = await signInProgrammatically(api.url, ALICE);

      // A shared project with Bob; each links their own checkout.
      const projectName = `Catch up ${Date.now()}`;
      await ap.getByTestId("sidebar-tab-shared").click();
      await ap.getByTestId("shared-new-project-btn").click();
      await ap.getByTestId("shared-new-project-name").fill(projectName);
      await ap.getByTestId("shared-new-project-create").click();
      await expect(ap.getByTestId("shared-project-name")).toHaveText(projectName, SERVER);
      await ap.getByTestId("shared-members-btn").click();
      await addMemberFromDialog(ap, "bob@conflux.local", { apiUrl: api.url, user: BOB });
      await ap.keyboard.press("Escape");
      await ap.getByTestId("sidebar-tab-team").click();
      await ap.getByTestId("team-link-suggested").click();
      await expect(ap.getByTestId("team-connection")).toHaveAttribute("data-status", "live", SERVER);
      const projectId = ((await observer.request("GET", "/projects")).json.data as Array<{ project_id: string; name: string }>).find((p) => p.name === projectName)!.project_id;
      await bp.getByTestId("sidebar-tab-team").click();
      await bp.getByTestId("team-link-menu").click();
      await bp.getByTestId(`team-link-${projectId}`).click();
      await expect(bp.getByTestId("team-connection")).toHaveAttribute("data-status", "live", SERVER);
      // Nothing missed yet: the Catch up button is disabled.
      await expect(bp.getByTestId("team-catchup-btn")).toBeDisabled();

      // Bob closes his app (his data directory and checkout stay).
      await bob.launched.app.close();

      // Alice's agent finishes a task while Bob is away.
      const route = (suffix: string): string => `/projects/${projectId}${suffix}`;
      const work = await observer.request("POST", route("/tasks"), { title: "Shop notes", status: "backlog" }, { "idempotency-key": `e2e-${Date.now()}-w` });
      expect(work.status, JSON.stringify(work.json)).toBe(201);
      const made = await observer.request("POST", route(`/tasks/${work.json.data.task_id as string}/subtasks`), { subtasks: [{ title: "Create notes.ts" }] }, { "idempotency-key": `e2e-${Date.now()}-s` });
      expect(made.status, JSON.stringify(made.json)).toBe(201);
      const notesTask = (made.json.data.subtasks as Array<{ task_id: string }>)[0]!.task_id;
      const row = ap.getByTestId(`team-subtask-${notesTask}`);
      await expect(row).toHaveAttribute("data-state", "ready", SERVER);
      await row.hover();
      await ap.getByTestId(`team-pickup-${notesTask}`).click();
      await ap.getByTestId(`team-pickup-${notesTask}-menu`).getByRole("menuitem", { name: /Agent 1/ }).click();
      await expect(ap.locator("#agent-timeline")).toContainText("Changes shared with the team", SERVER);
      await expect
        .poll(async () => ((await observer.request("GET", route(`/changesets?task_id=${notesTask}`))).json.data as unknown[]).length, SERVER)
        .toBeGreaterThan(0);
      const aliceNotes = await readFile(join(alice.dir, "notes.ts"));
      expect(aliceNotes.toString("utf8")).not.toBe(SEED["notes.ts"]);
      expect((await readFile(join(bob.dir, "notes.ts"))).toString("utf8")).toBe(SEED["notes.ts"]);

      // Bob comes back: one notice, Catch up, byte-equal.
      const back = await launchApp([], bob.dataDir, bob.env);
      open.push(back);
      const bp2 = await back.app.firstWindow();
      const notice = bp2.getByTestId("team-toast-catchup");
      await expect(notice).toBeVisible(SERVER);
      await expect(bp2.getByText(/While you were away, Alice.*'s agents finished 1 task \(1 file\)/)).toBeVisible();
      if (SHOTS) await bp2.screenshot({ path: join(SHOTS, "01-bob-catch-up-notice.png") });
      await bp2.getByTestId("team-catchup-apply").click();
      await expect(bp2.getByText(/Caught up: 1 file from Alice.*'s work while you were away/)).toBeVisible(SERVER);
      await expect.poll(async () => (await readFile(join(bob.dir, "notes.ts"))).equals(aliceNotes), SERVER).toBe(true);
      await bp2.getByTestId("sidebar-tab-team").click();
      await expect(bp2.getByTestId("team-catchup-btn")).toBeDisabled(SERVER);
      if (SHOTS) await bp2.screenshot({ path: join(SHOTS, "02-bob-caught-up.png") });
    } finally {
      for (const l of open) await l.close().catch(() => undefined);
    }
  });
});
