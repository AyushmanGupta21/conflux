import { test, expect, type Page } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import {
  ALICE,
  BACKEND_ENABLED,
  BOB,
  addMemberFromDialog,
  joinRealtime,
  signInProgrammatically,
  signInThroughUi,
  startApi,
  type ApiProcess,
} from "./helpers/backend";

/**
 * Team view (docs/plans/multi-device-agents.md, slice 3), end to end against the local backend.
 *
 * Alice uses the real desktop app. Bob is a second real member (Keycloak sign-in, CONFLUX
 * session, REST + realtime socket) whose "device" runs two agents. Alice must see, live and
 * without reloading: Bob's group and agents, the task, the file his agent claimed and is on,
 * the Explorer badge and editor notice on that file, her own agent's write to it refused with
 * Bob's agent named, and finally Bob's handoff with its note.
 *
 * Needs CONFLUX_E2E_BACKEND=1. Set CONFLUX_E2E_SHOTS=<dir> to also save screenshots of each
 * state in dark and light themes (a review aid; nothing is compared).
 */
const PORT = 4115;
const SERVER = { timeout: 90_000 };
const CLAIMED = "checkout.ts";
const ORIGINAL = "export function checkout(total: number): number {\n  return total;\n}\n";
const SHOTS = process.env["CONFLUX_E2E_SHOTS"];

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.mouse.move(-1, -1);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, `${name}-dark.png`) });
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

test.describe("team view: every agent on every device, live", () => {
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

  test("shows Bob's agents, claims, presence and handoff live; Alice's agent cannot write Bob's file", async () => {
    test.setTimeout(600_000);
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await mkdir(join(projectDir, "src"), { recursive: true });
    await writeFile(join(projectDir, CLAIMED), ORIGINAL);
    await writeFile(join(projectDir, "src", "orders.ts"), "export const orders = [];\n");
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "orders", gitRoot: null });

    const a = await launchApp([], userDataDir);
    const aw = await a.app.firstWindow();
    try {
      // ---- Signed out: the view says why it is empty and offers sign-in.
      await aw.getByTestId("sidebar-tab-team").click();
      await expect(aw.getByTestId("team-view")).toBeVisible();
      await expect(aw.getByTestId("team-signed-out")).toBeVisible();
      await expect(aw.getByTestId("team-signin-btn")).toBeVisible();
      await shot(aw, "01-signed-out");

      await signInThroughUi(a.app, a.userDataDir, aw, api.url, ALICE);
      const bob = await signInProgrammatically(api.url, BOB);

      // ---- A shared project with Bob as a member (the existing Shared Projects flow).
      const projectName = `Team ${Date.now()}`;
      await aw.getByTestId("sidebar-tab-shared").click();
      await aw.getByTestId("shared-new-project-btn").click();
      await aw.getByTestId("shared-new-project-name").fill(projectName);
      await aw.getByTestId("shared-new-project-create").click();
      await expect(aw.getByTestId("shared-project-name")).toHaveText(projectName, SERVER);
      await aw.getByTestId("shared-members-btn").click();
      await addMemberFromDialog(aw, "bob@conflux.local", { apiUrl: api.url, user: BOB });
      await aw.keyboard.press("Escape");

      // ---- Not linked: the Team view links the folder itself.
      await aw.getByTestId("sidebar-tab-team").click();
      await expect(aw.getByTestId("team-not-linked")).toBeVisible(SERVER);
      await shot(aw, "02-not-linked");
      // The project just opened in Shared Projects is offered first.
      const suggested = aw.getByTestId("team-link-suggested");
      await expect(suggested).toContainText(projectName);
      await suggested.click();

      // ---- Linked, nobody working yet.
      await expect(aw.getByTestId("team-empty")).toBeVisible(SERVER);
      await expect(aw.getByTestId("team-empty")).toContainText("No agents are working in this project yet");
      await expect(aw.getByTestId("team-connection")).toHaveAttribute("data-status", "live", SERVER);
      await shot(aw, "03-empty");

      const projects = (await bob.request("GET", "/projects")).json.data as Array<{ project_id: string; name: string }>;
      const projectId = projects.find((p) => p.name === projectName)!.project_id;
      const route = (suffix: string): string => `/projects/${projectId}${suffix}`;

      // ---- Bob's device: two agents, two runs, one claimed file, a heartbeat with progress.
      const register = async (clientId: string, name: string, role: string): Promise<string> => {
        const r = await bob.request("POST", route("/agents"), { client_agent_id: clientId, device_id: "bob-laptop", name, role });
        expect(r.status, JSON.stringify(r.json)).toBe(201);
        return r.json.data.agent_id as string;
      };
      const refactor = await register("bob-agent-1", "Refactor API", "backend");
      const docs = await register("bob-agent-2", "Docs Agent", "docs");
      const startRun = async (agentId: string, title: string): Promise<{ runId: string; taskId: string }> => {
        const r = await bob.request("POST", route("/agent-runs"), { agent_id: agentId, title });
        expect(r.status, JSON.stringify(r.json)).toBe(201);
        return { runId: r.json.data.run.run_id as string, taskId: r.json.data.task.task_id as string };
      };
      const refactorRun = await startRun(refactor, "Refactor the order API");
      await startRun(docs, "Document the order API");
      const claim = await bob.request("POST", route("/claims"), { agent_id: refactor, run_id: refactorRun.runId, resource_type: "file", resource_key: CLAIMED });
      expect(claim.status, JSON.stringify(claim.json)).toBe(201);
      const hb = await bob.request("POST", route(`/agents/${refactor}/heartbeat`), { status: "working", progress_note: "Split the router into modules." });
      expect(hb.status).toBe(200);
      const bobLive = await joinRealtime(api.url, bob, projectId);
      bobLive.presence(null, [{ agent_id: refactor, current_file: CLAIMED, current_tool: "write_file" }]);

      // ---- Alice sees it all, live (no reload, no manual refresh).
      const bobGroup = aw.getByTestId(`team-group-${bob.userId}`);
      await expect(bobGroup).toBeVisible(SERVER);
      await expect(bobGroup).toContainText("Bob");
      await expect(bobGroup).toHaveAttribute("data-me", "false");
      const refactorRow = aw.getByTestId(`team-agent-${refactor}`);
      await expect(refactorRow).toContainText("Refactor API");
      await expect(refactorRow).toHaveAttribute("data-state", "working", SERVER);
      await expect(aw.getByTestId(`team-agent-${docs}`)).toContainText("Docs Agent");
      await expect(aw.getByTestId(`team-agent-task-${refactor}`)).toHaveText("Refactor the order API", SERVER);
      await expect(aw.getByTestId(`team-agent-task-${docs}`)).toHaveText("Document the order API", SERVER);
      await expect(aw.getByTestId(`team-agent-note-${refactor}`)).toContainText("Split the router into modules.", SERVER);
      // Presence: the file and tool Bob's agent is on right now, and it is his claim.
      const onFile = aw.getByTestId(`team-agent-file-${refactor}`);
      await expect(onFile).toHaveAttribute("data-path", CLAIMED, SERVER);
      await expect(onFile).toContainText("write_file");
      await expect(onFile).toContainText("claimed");
      // Keyboard: the tree is one tab stop with arrow-key navigation.
      await aw.getByTestId("team-tree").focus();
      await aw.keyboard.press("End");
      await aw.keyboard.press("Home");
      await expect(aw.getByTestId("team-tree")).toHaveAttribute("aria-activedescendant", /team-row-group/);
      await shot(aw, "04-team-live");

      // ---- Explorer badge on the claimed file, with who/whose/what in the tooltip.
      await aw.getByTestId("sidebar-tab-files").click();
      const fileRow = aw.getByRole("treeitem", { name: /checkout\.ts/ });
      const badge = fileRow.getByTestId("explorer-agent-badge");
      await expect(badge).toBeVisible(SERVER);
      await expect(badge).toHaveAttribute("data-agents", new RegExp(refactor));
      await expect(fileRow.getByRole("button")).toHaveAttribute("aria-label", /Bob.*agent ‘Refactor API’ is editing this file · Refactor the order API/);
      await badge.hover();
      await expect(aw.getByRole("tooltip")).toContainText(/Bob.*'s agent ‘Refactor API’ is editing this file · Refactor the order API/, SERVER);
      await expect(aw.getByRole("treeitem", { name: /^orders\.ts/ }).getByTestId("explorer-agent-badge")).toHaveCount(0);

      // ---- Editor: the breadcrumb row's hint (who and the task in its tooltip), and a marker on its tab.
      await fileRow.click();
      const hint = aw.getByTestId("editor-agent-hint");
      await expect(hint).toBeVisible(SERVER);
      await expect(hint).toContainText("An agent is editing checkout.ts");
      await expect(hint.getByRole("button", { name: /^Follow Bob.*'s agent ‘Refactor API’$/ })).toBeVisible();
      await hint.hover();
      await expect(aw.getByRole("tooltip")).toContainText(/Bob.*'s agent ‘Refactor API’ is editing this file · Refactor the order API/, SERVER);
      await aw.mouse.move(-1, -1);
      await expect(aw.getByTestId("editor-tab-checkout.ts").getByTestId("tab-agent-marker")).toBeVisible();
      await shot(aw, "05-explorer-editor");

      // ---- Alice's own agent (mock model) tries to write Bob's file: refused, Bob's agent named.
      await aw.getByTestId("sidebar-tab-agents").click();
      await aw.locator("#agent-task-title").fill(`Create ${CLAIMED}`);
      await aw.locator("#agent-start-btn").click();
      const timeline = aw.locator("#agent-timeline");
      await expect(timeline).toContainText("Refactor API", SERVER);
      await expect(timeline).toContainText("did not happen");
      await expect(aw.locator("#agent-task-title")).toBeVisible(SERVER);
      expect(await readFile(join(projectDir, CLAIMED), "utf8")).toBe(ORIGINAL);
      // Alice's own group comes first once she has an agent in the project.
      await aw.getByTestId("sidebar-tab-team").click();
      const groups = aw.locator('[data-testid^="team-group-"]');
      await expect(groups.first()).toHaveAttribute("data-me", "true", SERVER);
      await expect(groups).toHaveCount(2);

      // ---- Bob's agent hands off with a note: Alice sees it ready for pickup, live.
      const finished = await bob.request("POST", route(`/agent-runs/${refactorRun.runId}/finish`), {
        outcome: "handoff",
        handoff_note: "Router split; request validation is still missing.",
      });
      expect(finished.status, JSON.stringify(finished.json)).toBe(200);
      const handoff = aw.getByTestId(`team-handoff-${refactorRun.runId}`);
      await expect(handoff).toBeVisible(SERVER);
      await expect(handoff).toContainText("Refactor the order API");
      await expect(handoff).toContainText("ready for pickup");
      await expect(aw.getByTestId(`team-handoff-from-${refactorRun.runId}`)).toContainText(/Bob.*'s agent ‘Refactor API’ handed it off/);
      await expect(aw.getByTestId(`team-handoff-note-${refactorRun.runId}`)).toContainText("Router split; request validation is still missing.");
      await expect(refactorRow).toHaveAttribute("data-state", "idle", SERVER);
      // The claim went with the run; presence alone no longer marks the file (canonical state wins).
      await expect(aw.getByTestId(`team-agent-file-${refactor}`)).toHaveCount(0);
      await shot(aw, "06-handoff");
      await aw.getByTestId("sidebar-tab-files").click();
      await expect(aw.getByRole("treeitem", { name: /checkout\.ts/ }).getByTestId("explorer-agent-badge")).toHaveCount(0, SERVER);
      await expect(aw.getByTestId("editor-agent-hint")).toHaveCount(0);

      bobLive.close();

      // ---- Server down: the last known team stays on screen, marked offline, with a retry.
      await aw.getByTestId("sidebar-tab-team").click();
      await api.stop();
      await expect(aw.getByTestId("team-connection")).not.toHaveAttribute("data-status", "live", SERVER);
      await aw.getByTestId("team-refresh-btn").click();
      await expect(aw.getByTestId("team-stale-error")).toBeVisible(SERVER);
      await expect(aw.getByTestId(`team-group-${bob.userId}`)).toBeVisible();
      await shot(aw, "07-offline");
      // Back: it reconnects and refreshes by itself.
      api = await startApi(PORT);
      await expect(aw.getByTestId("team-connection")).toHaveAttribute("data-status", "live", SERVER);
      await expect(aw.getByTestId("team-stale-error")).toHaveCount(0, SERVER);
      await expect(aw.getByTestId(`team-handoff-${refactorRun.runId}`)).toBeVisible();
    } finally {
      await a.close();
    }
  });
});
