import { test, expect, type Page } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempUserDataDir, launchApp, type LaunchedApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { ALICE, BACKEND_ENABLED, BOB, addMemberFromDialog, signInProgrammatically, signInThroughUi, startApi, type ApiProcess, type Participant } from "./helpers/backend";

/**
 * Code between devices, both ways (docs/plans/multi-device-agents.md, slices 5 and 7), end to end
 * against the local backend with TWO real app instances (`CONFLUX_E2E_INSTANCE`), one per member,
 * each with its own checkout, on the mock model.
 *
 *  1. Live, Alice → Bob: Bob has notes.ts open while Alice's agent writes it; his editor shows
 *     the change live, attributed to her agent. He applies her shared change from the Team view:
 *     his buffer already has the text, so the tab ends clean, and both disks are byte-equal.
 *  2. Live, Bob → Alice: Alice has orders.ts open while Bob's agent writes it; she sees it live,
 *     attributed. Her next agent builds on his task: his code is applied to her disk before the
 *     agent's first turn (the timeline says so), byte-equal, and her tab ends clean.
 *  3. Conflict: Bob edited cart.ts himself; Alice's agent rewrote it. Applying keeps his file,
 *     keeps hers outside the workspace, and Compare shows both side by side.
 *  4. A file that can run code (package.json) waits for Bob's confirmation before it is written.
 *
 * Needs CONFLUX_E2E_BACKEND=1. CONFLUX_E2E_SHOTS=<dir> saves screenshots (dark and light).
 */
const PORT = 4122;
const SERVER = { timeout: 90_000 };
const SHOTS = process.env["CONFLUX_E2E_SHOTS"];

const SEED: Record<string, string> = {
  "README.md": "# Shop\n",
  "notes.ts": "// notes\n",
  "orders.ts": "// orders\n",
  "cart.ts": "// cart\n",
};

type Device = { name: "alice" | "bob"; launched: LaunchedApp; page: Page; dir: string; env: Record<string, string> };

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
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, `${name}-dark.png`) });
  if (!both) return;
  await setTheme(page, "light");
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, `${name}-light.png`) });
  await setTheme(page, "dark");
}

/**
 * A screenshot with a dialog open, in both themes: the theme menu sits behind the dialog, so the
 * light one is taken by closing it, switching theme and opening it again with `reopen`.
 */
async function dialogShot(page: Page, name: string, reopen: () => Promise<void>): Promise<void> {
  if (!SHOTS) return;
  await shot(page, name, false);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("team-changes-dialog")).toBeHidden();
  await setTheme(page, "light");
  await reopen();
  await page.mouse.move(-1, -1);
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(SHOTS, `${name}-light.png`) });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("team-changes-dialog")).toBeHidden();
  await setTheme(page, "dark");
  await reopen();
}

/** Opens a top-level file of the workspace in the editor and waits until it is a shared buffer. */
async function openShared(page: Page, name: string): Promise<void> {
  await page.getByTestId("sidebar-tab-files").click();
  await page.getByRole("treeitem", { name: new RegExp(name.replace(".", "\\.")) }).click();
  await expect(page.getByTestId(`editor-tab-${name}`)).toBeVisible(SERVER);
  await expect(page.getByTestId("collab-status")).toHaveText("Live · shared", SERVER);
}

/** "Pick up" a ready subtask in the Team view with the first agent session on this device. */
async function pickUp(page: Page, taskId: string): Promise<void> {
  await page.getByTestId("sidebar-tab-team").click();
  const row = page.getByTestId(`team-subtask-${taskId}`);
  await expect(row).toHaveAttribute("data-state", "ready", SERVER);
  await row.hover();
  await page.getByTestId(`team-pickup-${taskId}`).click();
  await page.getByTestId(`team-pickup-${taskId}-menu`).getByRole("menuitem", { name: /Agent 1/ }).click();
  await expect(page.locator("#agent-timeline")).toBeVisible(SERVER);
}

test.describe("code between devices, both ways (two app instances)", () => {
  test.skip(!BACKEND_ENABLED, "requires the local backend stack (set CONFLUX_E2E_BACKEND=1)");
  // A UI step that cannot happen fails the test, not the overall limit.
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

  test("live edits and changesets reach the other device; a conflict keeps local edits and Compare shows both", async () => {
    test.setTimeout(1_200_000);
    const devices: Device[] = [];
    const launch = async (name: "alice" | "bob"): Promise<Device> => {
      const dataDir = await createTempUserDataDir();
      const dir = await createProjectDir();
      for (const [path, content] of Object.entries(SEED)) await writeFile(join(dir, path), content);
      await seedWorkspaceInDb(dataDir, { localPath: dir, workspaceName: "shop", gitRoot: null });
      const env = { CONFLUX_E2E_INSTANCE: name };
      const launched = await launchApp([], dataDir, env);
      const page = await launched.app.firstWindow();
      const d: Device = { name, launched, page, dir, env };
      devices.push(d);
      return d;
    };
    try {
      const alice = await launch("alice");
      const bob = await launch("bob");
      const ap = alice.page;
      const bp = bob.page;
      await signInThroughUi(alice.launched.app, alice.launched.userDataDir, ap, api.url, ALICE, alice.env);
      await signInThroughUi(bob.launched.app, bob.launched.userDataDir, bp, api.url, BOB, bob.env);
      const observer: Participant = await signInProgrammatically(api.url, ALICE);

      // ---- A shared project with Bob; each links their own checkout.
      const projectName = `Changes ${Date.now()}`;
      await ap.getByTestId("sidebar-tab-shared").click();
      await ap.getByTestId("shared-new-project-btn").click();
      await ap.getByTestId("shared-new-project-name").fill(projectName);
      await ap.getByTestId("shared-new-project-create").click();
      await expect(ap.getByTestId("shared-project-name")).toHaveText(projectName, SERVER);
      // Sharing agents' changes is on by default for a team project; the owner can switch it
      // off and back on (the server keeps the setting).
      const sharingSwitch = ap.getByTestId("shared-agent-changes-switch");
      await expect(sharingSwitch).toHaveAttribute("aria-checked", "true", SERVER);
      await expect(sharingSwitch).toBeEnabled();
      await sharingSwitch.click();
      await expect(sharingSwitch).toHaveAttribute("aria-checked", "false", SERVER);
      await expect(ap.getByText("Agents' changes now stay on their own device")).toBeVisible(SERVER);
      await sharingSwitch.click();
      await expect(sharingSwitch).toHaveAttribute("aria-checked", "true", SERVER);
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

      // ---- The work: one subtask per file; "summary" builds on Bob's orders.
      const route = (suffix: string): string => `/projects/${projectId}${suffix}`;
      const work = await observer.request("POST", route("/tasks"), { title: "Shop changes", status: "backlog" }, { "idempotency-key": `e2e-${Date.now()}-w` });
      expect(work.status, JSON.stringify(work.json)).toBe(201);
      const workId = work.json.data.task_id as string;
      const made = await observer.request(
        "POST",
        route(`/tasks/${workId}/subtasks`),
        {
          subtasks: [
            { title: "Create notes.ts" },
            { title: "Create orders.ts" },
            { title: "Create summary.ts", depends_on: [1] },
            { title: "Create cart.ts" },
            { title: "Create package.json" },
            { title: "Write orders.ts (Alice)" },
            { title: "Write orders.ts (Bob)" },
          ],
        },
        { "idempotency-key": `e2e-${Date.now()}-s` },
      );
      expect(made.status, JSON.stringify(made.json)).toBe(201);
      const [notesTask, ordersTask, summaryTask, cartTask, packageTask, ordersByAlice, ordersByBob] = (made.json.data.subtasks as Array<{ task_id: string }>).map((t) => t.task_id) as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      const changesetOf = async (taskId: string): Promise<string> => {
        let id: string | undefined;
        await expect
          .poll(async () => (id = ((await observer.request("GET", route(`/changesets?task_id=${taskId}`))).json.data as Array<{ changeset_id: string }>)[0]?.changeset_id), SERVER)
          .toBeTruthy();
        return id!;
      };
      const bytes = (d: Device, path: string): Promise<Buffer> => readFile(join(d.dir, path));

      // ---- 1. Alice → Bob, live: Bob has notes.ts open while Alice's agent writes it.
      await openShared(bp, "notes.ts");
      await openShared(ap, "README.md");
      await pickUp(ap, notesTask);
      const bobLines = bp.locator(".monaco-editor .view-lines");
      await expect(bobLines).toContainText("Generated by CONFLUX Agent for task: Create notes.ts", SERVER);
      const bobEdit = bp.getByTestId("editor-agent-edit");
      await expect(bobEdit).toHaveText(/Alice.*'s agent ‘Agent 1’ changed/, SERVER);
      // The agent's cursor shows where the change landed, named and in Alice's colour.
      await expect(bp.locator('[data-testid="remote-cursor"][data-kind="agent"]')).toContainText("Agent 1 · Alice", SERVER);
      await shot(bp, "01-bob-sees-alices-agent-live");
      await expect(ap.locator("#agent-timeline")).toContainText("Run completed", SERVER);
      await expect(ap.locator("#agent-timeline")).toContainText("Changes shared with the team", SERVER);
      // Only in Bob's buffer so far: his disk still has the seed.
      expect((await bytes(bob, "notes.ts")).toString("utf8")).toBe(SEED["notes.ts"]);

      // Bob applies Alice's change from the Team view; his buffer already has it: the tab ends clean.
      const notesChanges = await changesetOf(notesTask);
      await bp.getByTestId("sidebar-tab-team").click();
      await expect(bp.getByTestId(`team-changes-text-${notesTask}`)).toHaveText("1 file · not applied here", SERVER);
      await shot(bp, "02-bob-team-changes-not-applied");
      await bp.getByTestId(`team-changes-${notesTask}`).hover();
      await bp.getByTestId(`team-changes-apply-${notesChanges}`).click();
      await expect(bp.getByTestId(`team-changes-text-${notesTask}`)).toHaveText("1 file · applied here", SERVER);
      expect((await bytes(bob, "notes.ts")).equals(await bytes(alice, "notes.ts")), "notes.ts byte-equal on both checkouts").toBe(true);
      await expect(bp.getByTestId("editor-tab-notes.ts").locator(".editor-tab-dirty")).toHaveCount(0, SERVER);
      // View changes: the diff of Alice's change.
      await bp.getByTestId(`team-changes-${notesTask}`).hover();
      await bp.getByTestId(`team-changes-view-${notesChanges}`).click();
      await expect(bp.getByTestId("team-changes-dialog")).toBeVisible();
      await expect(bp.getByTestId("team-changes-file-notes.ts")).toHaveAttribute("data-outcome", "applied", SERVER);
      await expect(bp.getByTestId("team-changes-diff").locator(".monaco-diff-editor")).toBeVisible(SERVER);
      const viewNotes = async () => {
        await bp.getByTestId(`team-changes-${notesTask}`).hover();
        await bp.getByTestId(`team-changes-view-${notesChanges}`).click();
        await expect(bp.getByTestId("team-changes-diff").locator(".monaco-diff-editor")).toBeVisible(SERVER);
      };
      await dialogShot(bp, "03-bob-view-changes", viewNotes);
      await bp.keyboard.press("Escape");

      // ---- 2. Bob → Alice, live: Alice has orders.ts open while Bob's agent writes it.
      await openShared(ap, "orders.ts");
      await pickUp(bp, ordersTask);
      const aliceLines = ap.locator(".monaco-editor .view-lines");
      await expect(aliceLines).toContainText("Generated by CONFLUX Agent for task: Create orders.ts", SERVER);
      await expect(ap.getByTestId("editor-agent-edit")).toHaveText(/Bob.*'s agent ‘Agent 1’ changed/, SERVER);
      await shot(ap, "04-alice-sees-bobs-agent-live");
      await expect(bp.locator("#agent-timeline")).toContainText("Changes shared with the team", SERVER);
      // Alice's next agent builds on Bob's task: his code is on her disk before its first turn.
      await pickUp(ap, summaryTask);
      const aliceTimeline = ap.locator("#agent-timeline");
      await expect(aliceTimeline).toContainText("Changes from Bob", SERVER);
      await expect(aliceTimeline).toContainText("orders.ts · applied");
      await expect(aliceTimeline).toContainText("Run completed", SERVER);
      expect((await bytes(alice, "orders.ts")).equals(await bytes(bob, "orders.ts")), "orders.ts byte-equal on both checkouts").toBe(true);
      await expect(ap.getByTestId("editor-tab-orders.ts").locator(".editor-tab-dirty")).toHaveCount(0, SERVER);
      await shot(ap, "05-alice-run-starts-with-bobs-code");

      // ---- 2b. One file, both ways: both have orders.ts open; Alice's agent rewrites it (Bob sees
      // it live, in his buffer only). Bob syncs it to his disk from the Team view, then his agent
      // rewrites the file and Alice sees that live. (Without the sync, his agent would work from
      // the older file on disk and change the same lines: the shared document is then left alone
      // and the change travels as a changeset; see the plan's slice 7 known limits.)
      await openShared(bp, "orders.ts");
      await pickUp(ap, ordersByAlice);
      // No closing bracket: a teammate's live cursor label can render inside the line text ("(BobBob)").
      await expect(bobLines).toContainText("task: Write orders.ts (Alice", SERVER);
      await expect(bobEdit).toHaveText(/Alice.*'s agent ‘Agent 1’ changed/, SERVER);
      await expect(aliceTimeline).toContainText("Changes shared with the team", SERVER);
      const aliceOrders = await changesetOf(ordersByAlice);
      await bp.getByTestId("sidebar-tab-team").click();
      await bp.getByTestId(`team-changes-${ordersByAlice}`).hover();
      await bp.getByTestId(`team-changes-apply-${aliceOrders}`).click();
      await expect(bp.getByTestId(`team-changes-text-${ordersByAlice}`)).toHaveText("1 file · applied here", SERVER);
      expect((await bytes(bob, "orders.ts")).equals(await bytes(alice, "orders.ts")), "orders.ts byte-equal after Bob's sync").toBe(true);
      await pickUp(bp, ordersByBob);
      const bobTimeline = bp.locator("#agent-timeline");
      await expect(bobTimeline).toContainText("Shared live", SERVER);
      await expect(aliceLines).toContainText("task: Write orders.ts (Bob", SERVER);
      await expect(ap.getByTestId("editor-agent-edit")).toHaveText(/Bob.*'s agent ‘Agent 1’ changed/, SERVER);
      await shot(ap, "05b-alice-sees-bobs-agent-live-same-file");

      // ---- 3. Conflict: Bob changed cart.ts himself; Alice's agent rewrites it.
      await writeFile(join(bob.dir, "cart.ts"), "// cart, Bob's own edit\n");
      await pickUp(ap, cartTask);
      await expect(aliceTimeline).toContainText("Create cart.ts", SERVER);
      await expect(aliceTimeline).toContainText("Changes shared with the team", SERVER);
      const cartChanges = await changesetOf(cartTask);
      await bp.getByTestId("sidebar-tab-team").click();
      await expect(bp.getByTestId(`team-changes-text-${cartTask}`)).toHaveText("1 file · not applied here", SERVER);
      await bp.getByTestId(`team-changes-${cartTask}`).hover();
      await bp.getByTestId(`team-changes-apply-${cartChanges}`).click();
      // The conflict opens the changes on Compare: Bob's file next to Alice's version.
      await expect(bp.getByTestId("team-changes-dialog")).toBeVisible(SERVER);
      await expect(bp.getByTestId("team-changes-file-cart.ts")).toHaveAttribute("data-outcome", "conflict", SERVER);
      await expect(bp.getByTestId("team-changes-compare-view").locator(".monaco-diff-editor")).toBeVisible(SERVER);
      await expect(bp.getByTestId("team-changes-diff-label")).toContainText("Your file ↔ theirs · cart.ts");
      expect((await bytes(bob, "cart.ts")).toString("utf8"), "a conflict never overwrites").toBe("// cart, Bob's own edit\n");
      await dialogShot(bp, "06-bob-conflict-compare", async () => {
        await bp.getByTestId(`team-changes-${cartTask}`).hover();
        await bp.getByTestId(`team-changes-compare-${cartChanges}`).click();
        await expect(bp.getByTestId("team-changes-compare-view").locator(".monaco-diff-editor")).toBeVisible(SERVER);
      });
      await bp.keyboard.press("Escape");
      await expect(bp.getByTestId(`team-changes-text-${cartTask}`)).toHaveText("1 file · 1 conflict", SERVER);
      await expect(bp.getByTestId(`team-changes-${cartTask}`)).toHaveAttribute("data-state", "conflict");

      // ---- 3b. Take theirs: Bob resolves the conflict with Alice's version (confirmed first;
      // Cancel leaves his file alone).
      await bp.getByTestId(`team-changes-${cartTask}`).hover();
      await bp.getByTestId(`team-changes-compare-${cartChanges}`).click();
      await expect(bp.getByTestId("team-changes-file-cart.ts")).toHaveAttribute("data-outcome", "conflict", SERVER);
      await bp.getByTestId("team-changes-take-theirs").click();
      const takeTheirsConfirm = bp.getByTestId("team-changes-take-theirs-confirm");
      await expect(takeTheirsConfirm).toContainText("Replace your cart.ts with their version?");
      await takeTheirsConfirm.getByRole("button", { name: "Cancel" }).click();
      expect((await bytes(bob, "cart.ts")).toString("utf8"), "Cancel keeps Bob's file").toBe("// cart, Bob's own edit\n");
      await bp.getByTestId("team-changes-take-theirs").click();
      await takeTheirsConfirm.getByRole("button", { name: "Use their version" }).click();
      await expect(bp.getByTestId("team-changes-file-cart.ts")).toHaveAttribute("data-outcome", "applied", SERVER);
      expect((await bytes(bob, "cart.ts")).equals(await bytes(alice, "cart.ts")), "cart.ts byte-equal after Take theirs").toBe(true);
      await bp.keyboard.press("Escape");
      await expect(bp.getByTestId(`team-changes-text-${cartTask}`)).toHaveText("1 file · applied here", SERVER);

      // ---- 4. A file that can run code waits for Bob's confirmation.
      await pickUp(ap, packageTask);
      await expect(aliceTimeline).toContainText("Create package.json", SERVER);
      const packageChanges = await changesetOf(packageTask);
      await bp.getByTestId("sidebar-tab-team").click();
      // Finished work collapses: open it.
      const workRow = bp.getByTestId(`team-work-${workId}`);
      await expect(workRow).toHaveAttribute("data-progress", "All 7 done", SERVER);
      if ((await workRow.getAttribute("aria-expanded")) !== "true") await workRow.click();
      await expect(bp.getByTestId(`team-changes-text-${packageTask}`)).toHaveText("1 file · not applied here", SERVER);
      await bp.getByTestId(`team-changes-${packageTask}`).hover();
      await bp.getByTestId(`team-changes-view-${packageChanges}`).click();
      await bp.getByTestId("team-changes-apply").click();
      await expect(bp.getByTestId("team-changes-confirm")).toContainText("package.json", SERVER);
      await dialogShot(bp, "07-bob-confirm-file-that-can-run-code", async () => {
        await bp.getByTestId(`team-changes-${packageTask}`).hover();
        await bp.getByTestId(`team-changes-view-${packageChanges}`).click();
        await bp.getByTestId("team-changes-apply").click();
        await expect(bp.getByTestId("team-changes-confirm")).toContainText("package.json", SERVER);
      });
      await expect.poll(async () => (await readFile(join(bob.dir, "package.json")).catch(() => null)) === null, { timeout: 2_000 }).toBe(true);
      await bp.getByTestId("team-changes-confirm-apply").click();
      await expect(bp.getByTestId("team-changes-file-package.json")).toHaveAttribute("data-outcome", "applied", SERVER);
      expect((await bytes(bob, "package.json")).equals(await bytes(alice, "package.json")), "package.json byte-equal after confirmation").toBe(true);
      await bp.keyboard.press("Escape");
      await shot(bp, "08-bob-team-view-changes");

      // ---- 4b. Live cursors and Follow: Bob works in notes.ts while Alice is elsewhere. She sees
      // him in the title bar, follows him into his file, and sees his cursor as a floating name
      // tag (never part of the code text). Esc stops following.
      await openShared(bp, "notes.ts");
      await openShared(ap, "README.md");
      await bp.locator(".monaco-editor .view-lines").click();
      const bobAvatar = ap.getByTestId("titlebar-teammates").locator('[data-testid^="presence-avatar-"]');
      await expect(bobAvatar).toHaveCount(1, SERVER);
      await bobAvatar.click();
      await expect(bobAvatar).toHaveAttribute("aria-pressed", "true");
      await expect(ap.getByTestId("follow-banner")).toContainText("Following Bob", SERVER);
      // Following brings Alice to Bob's file: its path is in the breadcrumbs (the chip names only a file not open here).
      await expect(ap.getByTestId("editor-breadcrumbs")).toContainText("notes.ts", SERVER);
      await expect(ap.getByTestId("editor-tab-notes.ts")).toBeVisible(SERVER);
      const bobCursor = ap.getByTestId("remote-cursor");
      await expect(bobCursor).toBeVisible(SERVER);
      await expect(bobCursor).toContainText("Bob");
      await expect(ap.locator(".monaco-editor .view-lines")).not.toContainText("Bob");
      await shot(ap, "09-alice-follows-bob");
      await ap.keyboard.press("Escape");
      await expect(ap.getByTestId("follow-banner")).toHaveCount(0);
      await expect(bobAvatar).toHaveAttribute("aria-pressed", "false");

      // ---- 5. The disk button: Bob's shared buffer holds Alice's live edit while his disk has
      // something else. "Use the file on disk for everyone" (confirmed first) replaces the shared
      // version, and Alice's editor follows.
      await openShared(ap, "notes.ts");
      await openShared(bp, "notes.ts");
      await ap.locator(".monaco-editor .view-lines").click();
      await ap.keyboard.press("Control+End");
      await ap.keyboard.type("\n// live line from Alice");
      await expect(bobLines).toContainText("// live line from Alice", SERVER);
      await writeFile(join(bob.dir, "notes.ts"), "// notes, from Bob's disk\n");
      const differs = bp.getByTestId("editor-shared-disk-differs");
      await expect(differs).toBeVisible(SERVER);
      await bp.getByTestId("editor-shared-use-disk").click();
      await bp.getByTestId("editor-shared-use-disk-confirm").getByRole("button", { name: "Use the file on disk" }).click();
      await expect(aliceLines).toContainText("// notes, from Bob's disk", SERVER);
      await expect(aliceLines).not.toContainText("// live line from Alice", SERVER);
      await expect(differs).toHaveCount(0, SERVER);
    } finally {
      for (const d of devices) await d.launched.close();
    }
  });
});
