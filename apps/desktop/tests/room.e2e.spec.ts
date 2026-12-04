import { test, expect } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import WebSocket from "ws";
import * as Y from "yjs";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { ALICE, BACKEND_ENABLED, BOB, signInProgrammatically, signInThroughUi, startApi, type ApiProcess, type Participant, addMemberFromDialog } from "./helpers/backend";

/**
 * TASK-COLLAB-VS-001 — "The Room": Human A opens the project, Human B opens the same
 * project, both see each other, both edit, both see the changes, reconnect works.
 * Alice is the real desktop app (Monaco + Yjs binding); Bob is a second real participant
 * speaking the same realtime protocol with his own Y.Doc. Needs CONFLUX_E2E_BACKEND=1.
 */
const PORT = 4112;
const SERVER = { timeout: 90_000 };
const FILE = "src/app.ts";
const INITIAL = "export function total(items: number[]): number {\n  return items.reduce((a, b) => a + b, 0);\n}\n";

const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

/** Bob's editor: a Y.Doc on the realtime socket, plus presence. */
async function joinAsEditor(apiUrl: string, bob: Participant, projectId: string, documentId: string) {
  const doc = new Y.Doc();
  const text = doc.getText("content");
  const ws = new WebSocket(`${apiUrl.replace(/^http/, "ws")}/realtime`);
  const inbox: Array<Record<string, unknown>> = [];
  let live = false;
  ws.on("message", (d) => {
    const m = JSON.parse(d.toString()) as Record<string, unknown>;
    inbox.push(m);
    if ((m["type"] === "doc.sync" || m["type"] === "doc.update") && m["document_id"] === documentId) Y.applyUpdate(doc, unb64(m["update"] as string), "remote");
    if (m["type"] === "doc.sync") live = true;
  });
  doc.on("update", (u: Uint8Array, origin: unknown) => {
    if (origin !== "remote" && live) ws.send(JSON.stringify({ type: "doc.update", document_id: documentId, update: b64(u) }));
  });
  await new Promise<void>((r, j) => {
    ws.once("open", () => r());
    ws.once("error", j);
  });
  const send = (m: Record<string, unknown>) => ws.send(JSON.stringify(m));
  send({ type: "hello", protocol_version: 1, access_token: bob.token });
  await expect.poll(() => inbox.some((m) => m["type"] === "auth.ok"), SERVER).toBe(true);
  send({ type: "subscribe", channel: `project:${projectId}` });
  await expect.poll(() => inbox.some((m) => m["type"] === "subscribe.ok"), SERVER).toBe(true);
  send({ type: "sync.resume", project_id: projectId, after_sequence: 0 });
  send({ type: "doc.join", document_id: documentId, state_vector: b64(Y.encodeStateVector(doc)) });
  await expect.poll(() => live, SERVER).toBe(true);
  return {
    text,
    inbox,
    presence: (line: number, column: number) =>
      send({ type: "presence.update", project_id: projectId, status: "active", active_file: FILE, cursor: { line, column } }),
    close: () => ws.close(),
  };
}

test.describe("The Room (TASK-COLLAB-VS-001)", () => {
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

  test("two people open the same project, see each other, co-edit, and survive a reconnect", async () => {
    test.setTimeout(600_000);
    // Alice's local checkout of the project.
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await mkdir(join(projectDir, "src"), { recursive: true });
    await writeFile(join(projectDir, FILE), INITIAL);
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "orders", gitRoot: null });

    const a = await launchApp([], userDataDir);
    const aw = await a.app.firstWindow();
    await signInThroughUi(a.app, a.userDataDir, aw, api.url, ALICE);
    const bob = await signInProgrammatically(api.url, BOB);

    // Human A opens the project: shared project, Bob as developer, folder linked.
    const projectName = `Room ${Date.now()}`;
    await aw.getByTestId("sidebar-tab-shared").click();
    await aw.getByTestId("shared-new-project-btn").click();
    await aw.getByTestId("shared-new-project-name").fill(projectName);
    await aw.getByTestId("shared-new-project-create").click();
    await expect(aw.getByTestId("shared-project-name")).toHaveText(projectName, SERVER);
    await aw.getByTestId("shared-members-btn").click();
    await addMemberFromDialog(aw, "bob@conflux.local", { apiUrl: api.url, user: BOB });
    await aw.keyboard.press("Escape");
    await aw.getByTestId("shared-link-folder-btn").click();
    await expect(aw.getByTestId("shared-unlink-folder-btn")).toBeVisible(SERVER);
    await expect(aw.getByTestId("shared-live-indicator")).toHaveAttribute("data-status", "live", SERVER);

    // Alice opens the file: her copy seeds the shared document.
    await aw.getByTestId("sidebar-tab-files").click();
    await aw.getByRole("treeitem", { name: /src/ }).click();
    await aw.getByRole("treeitem", { name: /app\.ts/ }).click();
    await expect(aw.getByTestId("collab-status")).toHaveText("Live · shared", SERVER);

    // Human B opens the same project and file: he sees Alice's text.
    const projects = (await bob.request("GET", "/projects")).json.data as Array<{ project_id: string; name: string }>;
    const projectId = projects.find((p) => p.name === projectName)!.project_id;
    const resolved = await bob.request("POST", `/projects/${projectId}/documents`, { path: FILE });
    expect(resolved.json.data.created).toBe(false);
    const b = await joinAsEditor(api.url, bob, projectId, resolved.json.data.document_id as string);
    await expect.poll(() => b.text.toString(), SERVER).toBe(INITIAL);

    // Both see each other.
    b.presence(2, 10);
    await aw.getByTestId("sidebar-tab-shared").click();
    await expect(aw.getByTestId("presence-here-now")).toContainText("Bob", SERVER);
    await expect(aw.getByTestId("presence-here-now")).toContainText(FILE, SERVER);
    await expect(aw.locator(".remote-cursor-tag")).toContainText("Bob", SERVER);
    await expect.poll(() => b.inbox.some((m) => m["type"] === "presence" && JSON.stringify(m).includes("Alice")), SERVER).toBe(true);

    // Both edit; both see the changes.
    await aw.locator(".monaco-editor .view-lines").click();
    await aw.keyboard.press("Control+End");
    await aw.keyboard.type("// alice was here\n");
    await expect.poll(() => b.text.toString(), SERVER).toContain("// alice was here");
    b.text.insert(0, "// bob says hi\n");
    await expect(aw.locator(".monaco-editor .view-lines")).toContainText("// bob says hi", SERVER);

    // Reconnect works: the server restarts, Alice's editor goes live again and keeps co-editing.
    b.close();
    await api.stop();
    await expect(aw.getByTestId("collab-status")).toHaveText("Offline · will sync", SERVER);
    await aw.keyboard.type("// typed while offline\n");
    api = await startApi(PORT);
    await expect(aw.getByTestId("collab-status")).toHaveText("Live · shared", SERVER);
    const bobAgain = await signInProgrammatically(api.url, BOB);
    const b2 = await joinAsEditor(api.url, bobAgain, projectId, resolved.json.data.document_id as string);
    await expect.poll(() => b2.text.toString(), SERVER).toContain("// typed while offline");
    expect(b2.text.toString()).toContain("// bob says hi");
    expect(b2.text.toString()).toContain("// alice was here");
    b2.text.insert(b2.text.length, "// back online\n");
    await expect(aw.locator(".monaco-editor .view-lines")).toContainText("// back online", SERVER);
    b2.close();
    await a.close();
  });
});
