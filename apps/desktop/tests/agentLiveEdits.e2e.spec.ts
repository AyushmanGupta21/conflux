import { test, expect, type Page } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import WebSocket from "ws";
import * as Y from "yjs";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { ALICE, BACKEND_ENABLED, BOB, addMemberFromDialog, signInProgrammatically, signInThroughUi, startApi, type ApiProcess, type Participant } from "./helpers/backend";
import { captureBurst, fastestPointerMove, startPlaybackTrace, stopPlaybackTrace } from "./helpers/playbackFrames";

/**
 * Live agent edits (docs/plans/multi-device-agents.md, slice 5), end to end against the local
 * backend.
 *
 * Alice uses the real desktop app. Bob is a second real member whose "device" speaks the same
 * REST + realtime protocol with his own Y.Doc, and runs an agent that holds a claim.
 *  1. Alice has a shared file open with an unsaved edit at the top; Bob's agent edits a line
 *     further down. Alice's editor shows the change live, without a reload, both edits survive,
 *     and the change is attributed to Bob's agent. An edit tagged with an agent that holds no
 *     claim is refused by the server and never reaches her.
 *  2. Alice's own agent (mock model) writes a file Bob has open: Bob's document receives the
 *     change tagged with Alice's agent, and Alice's timeline says it was shared live.
 *
 * Needs CONFLUX_E2E_BACKEND=1. CONFLUX_E2E_SHOTS=<dir> saves screenshots (dark and light).
 * CONFLUX_E2E_FRAMES=<dir> saves about 30 frames over 3 s of the first live edit playing, and
 * checks its pointer never jumps (helpers/playbackFrames.ts).
 */
const FRAMES = process.env["CONFLUX_E2E_FRAMES"];
const PORT = 4117;
const SERVER = { timeout: 90_000 };
const SHOTS = process.env["CONFLUX_E2E_SHOTS"];
const FILE = "src/orders.ts";
const INITIAL = [
  "export interface Order {",
  "  id: string;",
  "  items: number[];",
  "}",
  "",
  "export function total(order: Order): number {",
  "  return order.items.reduce((a, b) => a + b, 0);",
  "}",
  "",
  "export function isEmpty(order: Order): boolean {",
  "  return order.items.length === 0;",
  "}",
  "",
].join("\n");
const NOTES = "notes.ts";
const NOTES_INITIAL = "// notes\n";

const b64 = (u: Uint8Array): string => Buffer.from(u).toString("base64");
const unb64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "base64"));

async function setTheme(page: Page, theme: "dark" | "light"): Promise<void> {
  await page.getByTestId("activity-settings-btn").click();
  await page.getByRole("menuitem", { name: /Theme/ }).click();
  await page.getByRole("menuitemradio", { name: theme === "dark" ? /Dark/ : /Light/ }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.mouse.move(-1, -1);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}

/** Bob's editor on one shared document: a Y.Doc on the realtime socket. Edits made while `agentId` is set are his agent's. */
async function joinAsEditor(apiUrl: string, bob: Participant, projectId: string, documentId: string) {
  const doc = new Y.Doc();
  const text = doc.getText("content");
  const ws = new WebSocket(`${apiUrl.replace(/^http/, "ws")}/realtime`);
  const inbox: Array<Record<string, unknown>> = [];
  let live = false;
  let agentId: string | null = null;
  let updates = 0;
  ws.on("message", (d) => {
    const m = JSON.parse(d.toString()) as Record<string, unknown>;
    inbox.push(m);
    if ((m["type"] === "doc.sync" || m["type"] === "doc.update") && m["document_id"] === documentId) Y.applyUpdate(doc, unb64(m["update"] as string), "remote");
    if (m["type"] === "doc.sync") live = true;
  });
  doc.on("update", (u: Uint8Array, origin: unknown) => {
    if (origin === "remote" || !live) return;
    updates += 1;
    ws.send(JSON.stringify({ type: "doc.update", document_id: documentId, update: b64(u), update_id: `bob-${updates}`, ...(agentId ? { agent_id: agentId } : {}) }));
  });
  await new Promise<void>((r, j) => {
    ws.once("open", () => r());
    ws.once("error", j);
  });
  const send = (m: Record<string, unknown>): void => ws.send(JSON.stringify(m));
  send({ type: "hello", protocol_version: 1, access_token: bob.token });
  await expect.poll(() => inbox.some((m) => m["type"] === "auth.ok"), SERVER).toBe(true);
  send({ type: "subscribe", channel: `project:${projectId}` });
  await expect.poll(() => inbox.some((m) => m["type"] === "subscribe.ok"), SERVER).toBe(true);
  send({ type: "sync.resume", project_id: projectId, after_sequence: 0 });
  send({ type: "doc.join", document_id: documentId, state_vector: b64(Y.encodeStateVector(doc)) });
  await expect.poll(() => live, SERVER).toBe(true);
  return {
    doc,
    text,
    inbox,
    /** Runs `edit` as one change made by `agent` (null: Bob himself). */
    as: (agent: string | null, edit: () => void): void => {
      agentId = agent;
      doc.transact(edit);
      agentId = null;
    },
    insertBefore: (find: string, insertion: string): void => {
      const at = text.toString().indexOf(find);
      expect(at, `"${find}" in Bob's copy`).toBeGreaterThanOrEqual(0);
      text.insert(at, insertion);
    },
    replace: (find: string, replacement: string): void => {
      const at = text.toString().indexOf(find);
      expect(at, `"${find}" in Bob's copy`).toBeGreaterThanOrEqual(0);
      text.delete(at, find.length);
      text.insert(at, replacement);
    },
    presence: (activeFile: string | null, agents?: Array<{ agent_id: string; current_file?: string | null; current_tool?: string | null }>) =>
      send({ type: "presence.update", project_id: projectId, status: "active", active_file: activeFile, ...(agents ? { agents } : {}) }),
    close: () => ws.close(),
  };
}

test.describe("live agent edits across devices", () => {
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

  test("a teammate's open editor shows an agent's edit live, attributed; an agent's write reaches a teammate's document", async () => {
    test.setTimeout(600_000);
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await mkdir(join(projectDir, "src"), { recursive: true });
    await writeFile(join(projectDir, FILE), INITIAL);
    await writeFile(join(projectDir, NOTES), NOTES_INITIAL);
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "orders", gitRoot: null });

    const a = await launchApp([], userDataDir);
    const aw = await a.app.firstWindow();
    const closers: Array<() => void> = [];
    try {
      await signInThroughUi(a.app, a.userDataDir, aw, api.url, ALICE);
      const bob = await signInProgrammatically(api.url, BOB);

      // ---- A shared project with Bob as a member, linked to this folder from the Team view.
      const projectName = `Live edits ${Date.now()}`;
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

      // ---- Alice opens the file: her copy seeds the shared document.
      await aw.getByTestId("sidebar-tab-files").click();
      await aw.getByRole("treeitem", { name: /src/ }).click();
      await aw.getByRole("treeitem", { name: /orders\.ts/ }).click();
      await expect(aw.getByTestId("collab-status")).toHaveText("Live · shared", SERVER);

      // ---- Bob's device: an agent on a run, holding a claim on the file, with the file open.
      const register = async (clientId: string, name: string): Promise<string> => {
        const r = await bob.request("POST", route("/agents"), { client_agent_id: clientId, device_id: "bob-laptop", name, role: "backend" });
        expect(r.status, JSON.stringify(r.json)).toBe(201);
        return r.json.data.agent_id as string;
      };
      const refactor = await register("bob-agent-1", "Refactor API");
      const docsAgent = await register("bob-agent-2", "Docs Agent");
      const started = await bob.request("POST", route("/agent-runs"), { agent_id: refactor, title: "Refactor the order API" });
      expect(started.status, JSON.stringify(started.json)).toBe(201);
      const claim = await bob.request("POST", route("/claims"), { agent_id: refactor, run_id: started.json.data.run.run_id, resource_type: "file", resource_key: FILE });
      expect(claim.status, JSON.stringify(claim.json)).toBe(201);
      const resolved = await bob.request("POST", route("/documents"), { path: FILE });
      expect(resolved.json.data.created).toBe(false);
      const b = await joinAsEditor(api.url, bob, projectId, resolved.json.data.document_id as string);
      closers.push(b.close);
      await expect.poll(() => b.text.toString(), SERVER).toBe(INITIAL);
      b.presence(FILE, [{ agent_id: refactor, current_file: FILE, current_tool: "write_file" }]);
      // The breadcrumb row's hint: an agent is on the open file; who it is, in its tooltip.
      const hint = aw.getByTestId("editor-agent-hint");
      await expect(hint).toContainText(`An agent is editing ${FILE.split("/").pop()}`, SERVER);
      await hint.hover();
      await expect(aw.getByRole("tooltip")).toContainText(/Bob.*'s agent ‘Refactor API’ is editing this file/, SERVER);
      await aw.mouse.move(-1, -1);

      // ---- Alice has an unsaved edit at the top of the file.
      await aw.locator(".monaco-editor .view-lines").click();
      await aw.keyboard.press("Control+Home");
      await aw.keyboard.type("// Reviewed by Alice\n");
      await expect.poll(() => b.text.toString(), SERVER).toContain("// Reviewed by Alice\nexport interface Order");

      // ---- Bob's agent changes a line further down: Alice sees it live, attributed, and keeps her edit.
      if (FRAMES) await startPlaybackTrace(aw);
      b.as(refactor, () => b.replace("(a, b) => a + b", "(sum, price) => sum + price"));
      if (FRAMES) {
        await captureBurst(aw, FRAMES, "teammate-edit", 30, 100, { locator: aw.locator('[data-testid="remote-cursor"][data-kind="agent"]'), timeout: 90_000 });
        const samples = await stopPlaybackTrace(aw);
        await writeFile(join(FRAMES, "teammate-edit-trace.json"), JSON.stringify(samples));
        const fastest = fastestPointerMove(samples);
        expect(fastest.speed, `fastest pointer move ${fastest.jump.toFixed(1)} px`).toBeLessThanOrEqual(4);
      }
      const lines = aw.locator(".monaco-editor .view-lines");
      await expect(lines).toContainText("(sum, price) => sum + price", SERVER);
      await expect(lines).toContainText("// Reviewed by Alice");
      const status = aw.getByTestId("editor-agent-edit");
      await expect(status).toHaveText(/Bob.*'s agent ‘Refactor API’ changed line 8/, SERVER);
      await expect(status).toHaveAttribute("data-agent", refactor);
      // The agent's cursor, named, rests at the change.
      const agentCursorTag = aw.locator('[data-testid="remote-cursor"][data-kind="agent"] .remote-cursor-tag');
      await expect(agentCursorTag).toHaveText(/^Refactor\sAPI\s·\sBob\b/);
      // A pointer (not a text caret): it shows where the change landed, never someone typing.
      await expect(aw.locator('[data-testid="remote-cursor"][data-kind="agent"] .remote-cursor-pointer')).toHaveCount(1);
      await expect(aw.locator('[data-testid="remote-cursor"][data-kind="agent"] .remote-cursor-bar')).toHaveCount(0);
      await expect(aw.locator(".agent-edit-range").first()).toBeVisible();
      await shot(aw, "01-agent-edit-live-dark");
      // Bob's copy converges on both edits too.
      await expect.poll(() => b.text.toString(), SERVER).toContain("// Reviewed by Alice\nexport interface Order");
      expect(b.text.toString()).toContain("(sum, price) => sum + price");
      // Not reloaded from disk: Alice's file is unchanged until she saves.
      expect(await readFile(join(projectDir, FILE), "utf8")).toBe(INITIAL);

      // The highlight is brief: it clears by itself.
      await expect(aw.getByTestId("editor-agent-edit")).toHaveCount(0, { timeout: 20_000 });
      await expect(agentCursorTag).toHaveCount(0);

      // ---- Follow the agent from the breadcrumb row's hint (the chip replaces it); Esc stops following.
      const followAgent = aw.getByTestId("editor-agent-hint").getByRole("button", { name: /^Follow Bob.*'s agent ‘Refactor API’$/ });
      await expect(followAgent).toBeVisible(SERVER);
      await followAgent.click();
      await expect(aw.getByTestId("editor-agent-hint")).toHaveCount(0);
      const followBanner = aw.getByTestId("follow-banner");
      await expect(followBanner).toHaveAttribute("data-agent", refactor);
      await expect(followBanner).toContainText(/Following Refactor API · Bob/);
      await aw.keyboard.press("Escape");
      await expect(followBanner).toHaveCount(0);
      await expect(followAgent).toBeVisible();

      // ---- The same live edit in the light theme.
      await setTheme(aw, "light");
      b.as(refactor, () => b.insertBefore("  return order.items.reduce", "  if (isEmpty(order)) return 0;\n"));
      await expect(lines).toContainText("if (isEmpty(order)) return 0;", SERVER);
      await expect(aw.getByTestId("editor-agent-edit")).toHaveText(/changed line 8/, SERVER);
      await shot(aw, "02-agent-edit-live-light");
      await setTheme(aw, "dark");

      // ---- An edit tagged with an agent that holds no claim on the file is refused by the server.
      b.inbox.length = 0;
      b.as(docsAgent, () => b.text.insert(b.text.length, "// sneaky\n"));
      await expect.poll(() => b.inbox.find((m) => m["type"] === "error")?.["code"], SERVER).toBe("CONFLICT");
      await aw.waitForTimeout(1_000);
      await expect(lines).not.toContainText("// sneaky");

      // ---- Alice's agent writes a file Bob has open: his document gets it, tagged with her agent.
      const notes = await bob.request("POST", route("/documents"), { path: NOTES });
      expect(notes.json.data.created).toBe(true);
      const bn = await joinAsEditor(api.url, bob, projectId, notes.json.data.document_id as string);
      closers.push(bn.close);
      bn.text.insert(0, NOTES_INITIAL); // Bob seeds it, as his editor would.
      await expect.poll(() => bn.inbox.some((m) => m["type"] === "doc.ack"), SERVER).toBe(true);
      bn.inbox.length = 0;

      await aw.getByTestId("sidebar-tab-agents").click();
      await aw.locator("#agent-task-title").fill(`Create ${NOTES}`);
      await aw.locator("#agent-start-btn").click();
      const timeline = aw.locator("#agent-timeline");
      await expect(timeline).toContainText("Run completed", SERVER);
      await expect(timeline).toContainText("Shared live");
      await expect(timeline).toContainText(`teammates with ${NOTES} open see this change`);
      const written = await readFile(join(projectDir, NOTES), "utf8");
      expect(written).toContain("Generated by CONFLUX Agent");
      await expect.poll(() => bn.text.toString(), SERVER).toBe(written);
      const frame = bn.inbox.find((m) => m["type"] === "doc.update" && m["agent"]) as { agent: { agent_id: string; user_id: string } } | undefined;
      expect(frame, JSON.stringify(bn.inbox.map((m) => m["type"]))).toBeTruthy();
      const agents = (await bob.request("GET", route("/agents"))).json.data as Array<{ agent_id: string; name: string; owner: { user_id: string } }>;
      const alicesAgent = agents.find((x) => x.agent_id === frame!.agent.agent_id);
      expect(alicesAgent, JSON.stringify(agents)).toBeTruthy();
      expect(alicesAgent!.owner.user_id).toBe(frame!.agent.user_id);
      expect(frame!.agent.user_id).not.toBe(bob.userId);
      await shot(aw, "03-agent-write-shared-dark");
      await setTheme(aw, "light");
      await shot(aw, "03-agent-write-shared-light");
      await setTheme(aw, "dark");
    } finally {
      for (const close of closers) close();
      await a.close();
    }
  });
});
