import { createHash } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityItems, agentRuns, createDb, outbox, projectEvents, runChangesetFiles, runChangesets, tasks, withTenantTx } from "@conflux/db";
import { TEST_OWNER_URL } from "@conflux/db/testing";
import { createHarness, idemKey, type Harness, type TestUser } from "../testing/harness";
import { MAX_CHANGESET_FILES, MAX_CHANGESET_TEXT_BYTES, MAX_CHANGESET_WITHHELD } from "./changesets";

/**
 * Slice 7 of docs/plans/multi-device-agents.md, phase 1: code written by one member's agent
 * reaches a teammate's device through the server. Bob's agent changes files on his desktop;
 * his device uploads the change before it finishes the run; Alice's agent, starting the
 * subtask that waits on it, is told which changesets to apply, in order.
 */
let h: Harness;
let alice: TestUser; // owner
let bob: TestUser; // developer
let vera: TestUser; // member (viewer: reads, cannot write tasks)
let eve: TestUser; // another organisation
let projectId: string;
let otherProjectId: string;
const ids = { a1: "", b1: "", b2: "" };

const api = (suffix: string, project = projectId) => `/api/v1/projects/${project}${suffix}`;
const sha = (s: string) => createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex");

async function post(user: TestUser, suffix: string, payload?: Record<string, unknown>, extraHeaders: Record<string, string> = {}, project = projectId) {
  return h.app.inject({ method: "POST", url: api(suffix, project), headers: { ...user.headers, ...extraHeaders }, ...(payload ? { payload } : {}) });
}
async function get(user: TestUser, suffix: string, project = projectId) {
  return h.app.inject({ method: "GET", url: api(suffix, project), headers: user.headers });
}
async function patchProject(user: TestUser, payload: Record<string, unknown>) {
  return h.app.inject({ method: "PATCH", url: api(""), headers: user.headers, payload });
}
async function register(user: TestUser, device: string, local: string, name: string) {
  const res = await post(user, "/agents", { client_agent_id: local, device_id: device, name, role: "backend" });
  expect([200, 201]).toContain(res.statusCode);
  return res.json().data.agent_id as string;
}
async function createTask(user: TestUser, title: string, extra: Record<string, unknown> = {}) {
  const res = await h.app.inject({ method: "POST", url: api("/tasks"), headers: { ...user.headers, "idempotency-key": idemKey() }, payload: { title, ...extra } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().data.task_id as string;
}
/** Starts `agent` on a new task (or `taskId`); returns the run and the start response. */
async function start(user: TestUser, agent: string, task: { title: string } | { task_id: string }) {
  const res = await post(user, "/agent-runs", { agent_id: agent, ...task });
  expect(res.statusCode, res.body).toBe(201);
  const data = res.json().data;
  return { runId: data.run.run_id as string, taskId: data.task.task_id as string, data };
}
async function claim(user: TestUser, agent: string, runId: string, ...paths: string[]) {
  for (const p of paths) {
    const res = await post(user, "/claims", { agent_id: agent, run_id: runId, resource_type: "file", resource_key: p });
    expect([200, 201], res.body).toContain(res.statusCode);
  }
}
async function finish(user: TestUser, runId: string, outcome = "completed") {
  const res = await post(user, `/agent-runs/${runId}/finish`, { outcome, summary: "done" });
  expect(res.statusCode, res.body).toBe(200);
}
async function upload(user: TestUser, runId: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return post(user, `/agent-runs/${runId}/changeset`, body, headers);
}
const create = (path: string, after: string) => ({ path, op: "create", after_text: after });
async function asOwner<T>(fn: (db: ReturnType<typeof createDb>["db"]) => Promise<T>): Promise<T> {
  const owner = createDb(TEST_OWNER_URL, { max: 1 });
  try {
    return await fn(owner.db);
  } finally {
    await owner.close();
  }
}

beforeAll(async () => {
  h = await createHarness();
  alice = await h.signUp("Alice");
  bob = await h.signUp("Bob");
  vera = await h.signUp("Vera");
  eve = await h.signUp("Eve");
  const mk = async (name: string) =>
    (await h.app.inject({ method: "POST", url: "/api/v1/projects", headers: { ...alice.headers, "idempotency-key": idemKey() }, payload: { name } })).json().data
      .project_id as string;
  projectId = await mk("Shop");
  otherProjectId = await mk("Other");
  await h.addMember(alice, projectId, bob, "developer");
  await h.addMember(alice, projectId, vera, "member");
  ids.a1 = await register(alice, "alice-laptop", "agent-1", "UI Agent");
  ids.b1 = await register(bob, "bob-desktop", "agent-1", "API Agent");
  ids.b2 = await register(bob, "bob-desktop", "agent-2", "Test Agent");
});

afterAll(async () => {
  await h?.close();
});

describe("uploading a run's changes", () => {
  it("the run's owner uploads; every member reads it back with texts, hashes and exec flags; contents stay out of events", async () => {
    const run = await start(bob, ids.b1, { title: "Checkout API" });
    const files = ["src/checkout/api.ts", "package.json", ".vscode/tasks.json", "scripts/dev.sh", "vite.config.ts", "src/old.ts"];
    await claim(bob, ids.b1, run.runId, ...files);
    const apiTs = "export const MARKER_AFTER_API = 1;\n";
    const pkgBase = '{ "name": "shop", "scripts": {} }\n';
    const pkgAfter = '{ "name": "shop", "scripts": { "dev": "MARKER_AFTER_PKG" } }\n';
    const res = await upload(bob, run.runId, {
      kind: "complete",
      base_commit: "ABCDEF1234",
      files: [
        create("src/checkout/api.ts", apiTs),
        { path: "package.json", op: "modify", base_text: pkgBase, after_text: pkgAfter, base_sha256: sha(pkgBase), after_sha256: sha(pkgAfter).toUpperCase() },
        { path: ".vscode/tasks.json", op: "modify", base_text: "{}\n", after_text: '{ "MARKER_AFTER_TASKS": true }\n' },
        create("scripts/dev.sh", "echo MARKER_AFTER_SH\n"),
        create("vite.config.ts", "export default {}; // MARKER_AFTER_VITE\n"),
        { path: "src/old.ts", op: "delete", base_text: "export const MARKER_BASE_OLD = 0;\n" },
      ],
      withheld: [{ path: ".env", reason: "sensitive" }],
    });
    expect(res.statusCode, res.body).toBe(201);
    const meta = res.json().data;
    expect(meta).toMatchObject({
      run_id: run.runId,
      task_id: run.taskId,
      work_task_id: null,
      agent: { agent_id: ids.b1, name: "API Agent", owner_user_id: bob.userId, owner_name: "Bob" },
      kind: "complete",
      file_count: 6,
      withheld_count: 1,
      base_commit: "abcdef1234",
      withheld: [{ path: ".env", reason: "sensitive" }],
      expires_at: null,
      expired: false,
    });
    expect(meta.changeset_id).toMatch(/^chs_[0-9A-Z]{26}$/);
    // The upload response carries hashes and flags, never the texts.
    expect(JSON.stringify(meta)).not.toContain("MARKER");

    // A viewer reads it: texts decompressed, hashes computed by the server, exec flags.
    const read = await get(vera, `/changesets/${meta.changeset_id}`);
    expect(read.statusCode, read.body).toBe(200);
    const byPath = new Map((read.json().data.files as Array<Record<string, unknown>>).map((f) => [f["path"], f]));
    expect([...byPath.keys()]).toEqual([".vscode/tasks.json", "package.json", "scripts/dev.sh", "src/checkout/api.ts", "src/old.ts", "vite.config.ts"]);
    expect(byPath.get("package.json")).toEqual({
      path: "package.json",
      op: "modify",
      base_sha256: sha(pkgBase),
      after_sha256: sha(pkgAfter),
      base_text: pkgBase,
      after_text: pkgAfter,
      size: Buffer.byteLength(pkgAfter),
      exec_sensitive: true,
    });
    expect(byPath.get("src/checkout/api.ts")).toMatchObject({ op: "create", base_sha256: null, base_text: null, after_text: apiTs, after_sha256: sha(apiTs), exec_sensitive: false });
    expect(byPath.get("src/old.ts")).toMatchObject({ op: "delete", after_sha256: null, after_text: null, exec_sensitive: false });
    for (const p of [".vscode/tasks.json", "scripts/dev.sh", "vite.config.ts"]) expect(byPath.get(p)!["exec_sensitive"], p).toBe(true);

    // The list is metadata only.
    const list = (await get(vera, `/changesets?task_id=${run.taskId}`)).json().data as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ changeset_id: meta.changeset_id, file_count: 6 });
    expect(list[0]).not.toHaveProperty("files");

    // Stored gzip-compressed; the event log, outbox and activity carry paths, never contents.
    await asOwner(async (db) => {
      const rows = await db.select().from(runChangesetFiles).where(eq(runChangesetFiles.changesetId, meta.changeset_id));
      expect(rows).toHaveLength(6);
      for (const r of rows) {
        const stored = r.afterText ?? r.baseText!;
        expect([stored[0], stored[1]]).toEqual([0x1f, 0x8b]);
      }
      const evts = await db.select().from(projectEvents).where(eq(projectEvents.projectId, projectId)).orderBy(asc(projectEvents.sequence));
      const created = evts.filter((e) => e.eventType === "changeset.created");
      expect(created).toHaveLength(1);
      expect(created[0]!.payload).toMatchObject({
        changeset_id: meta.changeset_id,
        run_id: run.runId,
        agent_id: ids.b1,
        file_count: 6,
        withheld_count: 1,
        files: expect.arrayContaining([{ path: "package.json", op: "modify", exec_sensitive: true }]),
      });
      const box = await db.select().from(outbox).where(eq(outbox.projectId, projectId));
      const activity = await db.select().from(activityItems).where(eq(activityItems.projectId, projectId));
      for (const text of [JSON.stringify(evts), JSON.stringify(box), JSON.stringify(activity)]) {
        expect(text).not.toContain("MARKER");
        expect(text).not.toContain(sha(pkgAfter));
      }
      expect(activity.find((a) => a.resourceType === "changeset")!.summary).toBe("API Agent shared its changes to 6 files");
    });
    await finish(bob, run.runId);
  });

  it("only the run's owner, only files the run claimed, only while it runs or within 24 h after it completed", async () => {
    const run = await start(bob, ids.b1, { title: "Cart totals" });
    await claim(bob, ids.b1, run.runId, "src/Cart.ts");
    const body = { kind: "complete", files: [create("src/cart.ts", "export const total = 0;\n")] };

    // Another member, a viewer, another organisation, another project, an unknown run.
    expect((await upload(alice, run.runId, body)).statusCode).toBe(403);
    expect((await upload(vera, run.runId, body)).statusCode).toBe(403);
    expect((await upload(eve, run.runId, body)).statusCode).toBe(404);
    expect((await post(bob, `/agent-runs/${run.runId}/changeset`, body, {}, otherProjectId)).statusCode).toBe(404);
    expect((await upload(bob, `run_${"0".repeat(26)}`, body)).statusCode).toBe(404);

    // A file the run never claimed.
    const unclaimed = await upload(bob, run.runId, { kind: "complete", files: [create("src/cart.ts", "x\n"), create("src/payments.ts", "y\n")] });
    expect(unclaimed.statusCode).toBe(409);
    expect(unclaimed.json().error.details).toEqual({ reason: "unclaimed_path", paths: ["src/payments.ts"] });

    // Finished as completed: the device may still upload (a retry), claims released or not.
    await finish(bob, run.runId);
    const late = await upload(bob, run.runId, body);
    expect(late.statusCode, late.body).toBe(201);
    expect(late.json().data.files[0].path).toBe("src/cart.ts");

    // More than 24 h after completion: refused.
    const old = await start(bob, ids.b1, { title: "Old work" });
    await claim(bob, ids.b1, old.runId, "src/old-work.ts");
    await finish(bob, old.runId);
    await asOwner((db) => db.update(agentRuns).set({ endedAt: new Date(Date.now() - 25 * 3600_000) }).where(eq(agentRuns.id, old.runId)));
    const tooLate = await upload(bob, old.runId, { kind: "complete", files: [create("src/old-work.ts", "x\n")] });
    expect(tooLate.statusCode).toBe(409);
    expect(tooLate.json().error.details).toMatchObject({ reason: "run_not_active", run_status: "completed" });

    // A run that was handed off never shares as completed work.
    const handed = await start(bob, ids.b1, { title: "Handed off" });
    await claim(bob, ids.b1, handed.runId, "src/handed.ts");
    await finish(bob, handed.runId, "handoff");
    const refused = await upload(bob, handed.runId, { kind: "partial", files: [create("src/handed.ts", "x\n")] });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.details.reason).toBe("run_not_active");
  });

  it("refuses unsafe paths, hash mismatches, credentials, malformed files and oversize bodies", async () => {
    const run = await start(bob, ids.b2, { title: "Validation" });
    await claim(bob, ids.b2, run.runId, "src/ok.ts");
    const one = (file: Record<string, unknown>) => upload(bob, run.runId, { kind: "complete", files: [file] });
    const expect400 = async (res: Awaited<ReturnType<typeof upload>>, label: string, reason?: string) => {
      expect(res.statusCode, `${label}: ${res.body}`).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
      if (reason) expect(res.json().error.details.reason, label).toBe(reason);
    };

    for (const path of [
      "../outside.ts",
      "src/../../outside.ts",
      "/etc/passwd",
      "C:/Windows/win.ini",
      "C:\\Windows\\win.ini",
      "\\\\server\\share\\x.ts",
      ".git/config",
      "src/.git/hooks/pre-commit",
      ".GIT/HEAD",
      ".conflux/agents.db",
      "src/a.ts:secret",
      "CON",
      "src/aux.ts",
      "src/trailing.",
      "src/trailing /a.ts",
      "src//double.ts",
    ]) {
      await expect400(await one(create(path, "x\n")), path);
    }
    // Withheld entries follow the same path rules.
    await expect400(await upload(bob, run.runId, { kind: "complete", files: [], withheld: [{ path: "../x", reason: "secret" }] }), "withheld traversal");

    // Hashes are recomputed: a mismatch is refused.
    await expect400(await one({ path: "src/ok.ts", op: "create", after_text: "a\n", after_sha256: sha("b\n") }), "sha", "sha_mismatch");
    await expect400(await one({ path: "src/ok.ts", op: "modify", base_text: "a\n", base_sha256: sha("b\n"), after_text: "c\n" }), "base sha", "sha_mismatch");
    // Sensitive names and credentials are never stored (the device should have withheld them).
    await expect400(await one(create(".env.local", "X=1\n")), ".env", "sensitive_path");
    await expect400(await one(create("certs/server.pem", "x\n")), "pem", "sensitive_path");
    const leaked = await one(create("src/ok.ts", `const key = "${"AKIA" + "Z".repeat(16)}";\n`));
    await expect400(leaked, "secret", "secret_content");
    expect(leaked.body).not.toContain("AKIA");
    await expect400(await one(create("src/ok.ts", "bin\u0000ary")), "binary", "binary");
    // The shape of each operation.
    await expect400(await one({ path: "src/ok.ts", op: "create", base_text: "a", after_text: "b" }), "create with base");
    await expect400(await one({ path: "src/ok.ts", op: "modify", after_text: "b" }), "modify without base");
    await expect400(await one({ path: "src/ok.ts", op: "delete", base_text: "a", after_text: "b" }), "delete with after");
    await expect400(await one({ path: "src/ok.ts", op: "delete" }), "delete without base");
    await expect400(await one({ path: "src/ok.ts", op: "rename", after_text: "b" }), "unknown op");
    await expect400(await one({ path: "src/ok.ts", op: "create", after_text: "b", mode: "755" }), "unknown field");
    await expect400(await upload(bob, run.runId, { kind: "everything", files: [] }), "kind");
    await expect400(
      await upload(bob, run.runId, { kind: "complete", files: [create("src/ok.ts", "a"), create("SRC/OK.ts", "b")] }),
      "duplicate path",
      "duplicate_path",
    );
    await expect400(
      await upload(bob, run.runId, { kind: "complete", files: [create("src/ok.ts", "a")], withheld: [{ path: "src/OK.ts", reason: "secret" }] }),
      "file also withheld",
      "duplicate_path",
    );

    // Caps: files, bytes per text (multi-byte characters count as bytes), total bytes, withheld.
    await expect400(
      await upload(bob, run.runId, { kind: "complete", files: Array.from({ length: MAX_CHANGESET_FILES + 1 }, (_, i) => create(`src/f${i}.ts`, "x")) }),
      "51 files",
    );
    await expect400(await one(create("src/ok.ts", "x".repeat(MAX_CHANGESET_TEXT_BYTES + 1))), "text chars");
    await expect400(await one(create("src/ok.ts", "é".repeat(MAX_CHANGESET_TEXT_BYTES / 2 + 1))), "text bytes", "too_large");
    const big = "y".repeat(450 * 1024);
    await expect400(
      await upload(bob, run.runId, { kind: "complete", files: Array.from({ length: 5 }, (_, i) => create(`src/big${i}.ts`, big)) }),
      "total bytes",
      "too_large",
    );
    await expect400(
      await upload(bob, run.runId, {
        kind: "complete",
        files: [],
        withheld: Array.from({ length: MAX_CHANGESET_WITHHELD + 1 }, (_, i) => ({ path: `w/${i}.bin`, reason: "binary" })),
      }),
      "withheld cap",
    );
    // A body over the route limit (3 MiB) is refused before it is parsed.
    const huge = await upload(bob, run.runId, { kind: "complete", files: Array.from({ length: 7 }, (_, i) => create(`src/h${i}.ts`, big)) });
    expect(huge.statusCode).toBe(400);

    // Nothing above was stored; a valid upload at the limits still goes through.
    expect((await get(bob, `/changesets?run_id=${run.runId}`)).json().data).toEqual([]);
    const fine = await one(create("src/ok.ts", "é".repeat(MAX_CHANGESET_TEXT_BYTES / 2)));
    expect(fine.statusCode, fine.body).toBe(201);
    await finish(bob, run.runId);
  });

  it("one changeset per run; an idempotency key replays the first answer", async () => {
    const run = await start(bob, ids.b2, { title: "Idempotent" });
    await claim(bob, ids.b2, run.runId, "src/idem.ts");
    const body = { kind: "complete", files: [create("src/idem.ts", "export const idem = 1;\n")] };
    const key = idemKey();
    const first = await upload(bob, run.runId, body, { "idempotency-key": key });
    expect(first.statusCode).toBe(201);
    const replay = await upload(bob, run.runId, body, { "idempotency-key": key });
    expect(replay.statusCode).toBe(201);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.json().data.changeset_id).toBe(first.json().data.changeset_id);
    // The same key with another body, and a second upload without a key.
    const reused = await upload(bob, run.runId, { ...body, kind: "partial" }, { "idempotency-key": key });
    expect(reused.statusCode).toBe(409);
    expect(reused.json().error.code).toBe("IDEMPOTENCY_REPLAY");
    const again = await upload(bob, run.runId, body);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.details).toEqual({ reason: "changeset_exists", changeset_id: first.json().data.changeset_id });
    expect((await get(bob, `/changesets?run_id=${run.runId}`)).json().data).toHaveLength(1);
    await finish(bob, run.runId);
  });

  it("owners and admins turn sharing off and on; developers and maintainers cannot; off refuses uploads", async () => {
    expect((await get(vera, "")).json().data.share_agent_changes).toBe(true);
    // Developers and maintainers cannot; project admins can (like owners).
    const ada = await h.signUp("Ada");
    const max = await h.signUp("Max");
    await h.addMember(alice, projectId, ada, "admin");
    await h.addMember(alice, projectId, max, "maintainer");
    expect((await patchProject(bob, { share_agent_changes: false })).statusCode).toBe(403);
    expect((await patchProject(max, { share_agent_changes: false })).statusCode).toBe(403);
    // A maintainer still edits the project's details.
    expect((await patchProject(max, { description: "The shop" })).statusCode).toBe(200);
    const byAdmin = await patchProject(ada, { share_agent_changes: false });
    expect(byAdmin.statusCode, byAdmin.body).toBe(200);
    expect(byAdmin.json().data.share_agent_changes).toBe(false);
    expect((await patchProject(ada, { share_agent_changes: true })).statusCode).toBe(200);
    const off = await patchProject(alice, { share_agent_changes: false });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json().data.share_agent_changes).toBe(false);

    const run = await start(bob, ids.b1, { title: "While off" });
    await claim(bob, ids.b1, run.runId, "src/off.ts");
    const refused = await upload(bob, run.runId, { kind: "complete", files: [create("src/off.ts", "x\n")] });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.details.reason).toBe("sharing_disabled");

    const on = await patchProject(alice, { share_agent_changes: true });
    expect(on.statusCode).toBe(200);
    expect(on.json().data.share_agent_changes).toBe(true);
    expect((await upload(bob, run.runId, { kind: "complete", files: [create("src/off.ts", "x\n")] })).statusCode).toBe(201);
    await finish(bob, run.runId);

    const evts = await asOwner((db) => db.select().from(projectEvents).where(eq(projectEvents.projectId, projectId)));
    const changes = evts.filter((e) => e.eventType === "project.updated").map((e) => (e.payload as { changes: unknown }).changes);
    expect(changes).toEqual([
      { description: "The shop" },
      { share_agent_changes: false },
      { share_agent_changes: true },
      { share_agent_changes: false },
      { share_agent_changes: true },
    ]);
    const summaries = await asOwner((db) => db.select({ s: activityItems.summary }).from(activityItems).where(eq(activityItems.projectId, projectId)));
    expect(summaries.map((r) => r.s)).toContain("Turned off sharing agents' changes between devices");
  });
});

describe("changesets in the work context", () => {
  let workId: string;
  let chain: Record<"a" | "b" | "c" | "d", string>;
  const csOf: Record<string, string> = {};

  it("a downstream agent gets every upstream changeset of the work item in completion order (A → B → C)", async () => {
    workId = await createTask(alice, "Gift cards", { status: "backlog" });
    const made = (
      await post(alice, `/tasks/${workId}/subtasks`, {
        subtasks: [
          { title: "A: card model" },
          { title: "B: card API", depends_on: [0] },
          { title: "C: card UI", depends_on: [1] },
          { title: "D: card tests", depends_on: [2] },
          { title: "Side: card docs" },
        ],
      })
    ).json().data.subtasks as Array<{ task_id: string }>;
    const [a, b, c, d, side] = made.map((t) => t.task_id) as [string, string, string, string, string];
    chain = { a, b, c, d };
    // D also waits on a task outside the work item: its changes are not part of this chain.
    const outside = await createTask(alice, "Outside the work item", { status: "ready" });
    expect((await post(alice, "/dependencies", { source_task_id: d, target_task_id: outside })).statusCode).toBe(201);

    const runTask = async (user: TestUser, agent: string, taskId: string, path: string, uploadAfterFinish = false) => {
      const run = await start(user, agent, { task_id: taskId });
      await claim(user, agent, run.runId, path);
      const send = () => upload(user, run.runId, { kind: "complete", files: [create(path, `// ${path}\n`)] });
      if (!uploadAfterFinish) {
        const res = await send();
        expect(res.statusCode, res.body).toBe(201);
        csOf[taskId] = res.json().data.changeset_id;
      }
      await finish(user, run.runId);
      return { run, send };
    };
    // A completes first but its device uploads only after B completed: order follows completion.
    const ra = await runTask(bob, ids.b1, a, "src/cards/model.ts", true);
    await runTask(bob, ids.b2, b, "src/cards/api.ts");
    const lateA = await ra.send();
    expect(lateA.statusCode).toBe(201);
    csOf[a] = lateA.json().data.changeset_id;
    expect(lateA.json().data.work_task_id).toBe(workId);
    await runTask(alice, ids.a1, side, "docs/cards.md");
    await runTask(bob, ids.b1, outside, "src/outside.ts");
    await runTask(alice, ids.a1, c, "src/cards/ui.tsx");

    // Alice's agent starts D: three changesets to apply, oldest completion first.
    const dRun = await start(alice, ids.a1, { task_id: d });
    const work = dRun.data.work;
    expect((work.changesets as Array<{ task_id: string }>).map((x) => x.task_id)).toEqual([a, b, c]);
    expect(work.changesets[0]).toEqual({
      changeset_id: csOf[a],
      run_id: ra.run.runId,
      task_id: a,
      title: "A: card model",
      completed_by: { agent_id: ids.b1, name: "API Agent", owner_user_id: bob.userId, owner_name: "Bob" },
      kind: "complete",
      file_count: 1,
      withheld_count: 0,
      completed_at: expect.any(String),
    });
    expect(work.changesets.map((x: { changeset_id: string }) => x.changeset_id)).toEqual([csOf[a], csOf[b], csOf[c]]);
    // Its direct upstream names the changeset too (the outside task is upstream, not in the chain).
    const upC = (work.upstream as Array<{ task_id: string; changeset: unknown }>).find((u) => u.task_id === c);
    expect(upC!.changeset).toEqual({ changeset_id: csOf[c], file_count: 1, withheld_count: 0 });
    const upOutside = (work.upstream as Array<{ task_id: string; changeset: { changeset_id: string } | null }>).find((u) => u.task_id === outside);
    expect(upOutside!.changeset).not.toBeNull();
    expect(work.changesets.map((x: { task_id: string }) => x.task_id)).not.toContain(outside);
    expect(work.changesets.map((x: { task_id: string }) => x.task_id)).not.toContain(side);
    await finish(alice, dRun.runId, "cancelled");

    // With sharing off, no changeset is offered to agents.
    await patchProject(alice, { share_agent_changes: false });
    const offRun = await start(alice, ids.a1, { task_id: d });
    expect(offRun.data.work.changesets).toEqual([]);
    expect((offRun.data.work.upstream as Array<{ changeset: unknown }>).every((u) => u.changeset === null)).toBe(true);
    await finish(alice, offRun.runId, "cancelled");
    await patchProject(alice, { share_agent_changes: true });
  });

  it("contents are dropped 30 days after the work item is done: 410 with the metadata, the row stays", async () => {
    const id = csOf[chain.b]!;
    // Done 29 days ago: still there, with its expiry date.
    await asOwner((db) => db.update(tasks).set({ status: "done", completedAt: new Date(Date.now() - 29 * 86400_000) }).where(eq(tasks.id, workId)));
    const kept = await get(vera, `/changesets/${id}`);
    expect(kept.statusCode).toBe(200);
    expect(kept.json().data.expired).toBe(false);
    expect(Date.parse(kept.json().data.expires_at)).toBeGreaterThan(Date.now());

    // Done 31 days ago: gone.
    await asOwner((db) => db.update(tasks).set({ completedAt: new Date(Date.now() - 31 * 86400_000) }).where(eq(tasks.id, workId)));
    const gone = await get(vera, `/changesets/${id}`);
    expect(gone.statusCode).toBe(410);
    expect(gone.json().error.code).toBe("GONE");
    expect(gone.json().error.details).toMatchObject({ reason: "expired", changeset: { changeset_id: id, task_id: chain.b, file_count: 1, expired: true } });
    expect(gone.body).not.toContain("// src/cards/api.ts");
    await asOwner(async (db) => {
      expect(await db.select().from(runChangesetFiles).where(eq(runChangesetFiles.changesetId, id))).toEqual([]);
      const [row] = await db.select().from(runChangesets).where(eq(runChangesets.id, id));
      expect(row!.expiresAt).not.toBeNull();
    });
    // Every changeset of the work item is past retention, so none is offered any more.
    const list = (await get(alice, `/changesets?work_task_id=${workId}`)).json().data as Array<{ expired: boolean }>;
    expect(list.length).toBe(4);
    expect(list.every((c) => c.expired)).toBe(true);
    // A changeset outside that work item is untouched.
    const others = (await get(alice, "/changesets?limit=200")).json().data as Array<{ work_task_id: string | null; expired: boolean }>;
    expect(others.filter((c) => c.work_task_id !== workId).every((c) => !c.expired)).toBe(true);
  });
});

describe("partial changesets of a handed-off task", () => {
  it("the agent picking up a handed-off task gets the code the earlier runs shared before their handoffs, oldest first", async () => {
    // A lone task (no work item): Bob's agent starts it, shares what it wrote so far, is stopped.
    const task = await createTask(alice, "Refund flow", { status: "ready" });
    const first = await start(bob, ids.b1, { task_id: task });
    await claim(bob, ids.b1, first.runId, "src/refunds/model.ts");
    const p1 = await upload(bob, first.runId, { kind: "partial", files: [create("src/refunds/model.ts", "export type Refund = { id: string };\n")] });
    expect(p1.statusCode, p1.body).toBe(201);
    expect(p1.json().data.kind).toBe("partial");
    await finish(bob, first.runId, "handoff");

    // Alice's agent picks it up: the partial changeset is offered, with its kind.
    const second = await start(alice, ids.a1, { task_id: task });
    expect(second.data.handoff.from_run_id).toBe(first.runId);
    expect(second.data.work.changesets).toEqual([
      {
        changeset_id: p1.json().data.changeset_id,
        run_id: first.runId,
        task_id: task,
        title: "Refund flow",
        completed_by: { agent_id: ids.b1, name: "API Agent", owner_user_id: bob.userId, owner_name: "Bob" },
        kind: "partial",
        file_count: 1,
        withheld_count: 0,
        completed_at: expect.any(String),
      },
    ]);
    // Alice's run continues on top of it, shares its own progress and hands off as well.
    await claim(alice, ids.a1, second.runId, "src/refunds/api.ts");
    const p2 = await upload(alice, second.runId, { kind: "partial", files: [create("src/refunds/api.ts", "export const refund = () => 0;\n")] });
    expect(p2.statusCode, p2.body).toBe(201);
    await finish(alice, second.runId, "failed");

    // The third run gets both, in the order they were made.
    const third = await start(bob, ids.b2, { task_id: task });
    expect((third.data.work.changesets as Array<{ changeset_id: string; kind: string }>).map((c) => [c.changeset_id, c.kind])).toEqual([
      [p1.json().data.changeset_id, "partial"],
      [p2.json().data.changeset_id, "partial"],
    ]);
    // A completed run's changeset of the same task is not a handoff: it is not offered here.
    await claim(bob, ids.b2, third.runId, "src/refunds/ui.ts");
    expect((await upload(bob, third.runId, { kind: "complete", files: [create("src/refunds/ui.ts", "// ui\n")] })).statusCode).toBe(201);
    await finish(bob, third.runId);

    // While sharing is off, nothing is offered.
    const other = await createTask(alice, "Refund emails", { status: "ready" });
    const r1 = await start(bob, ids.b1, { task_id: other });
    await claim(bob, ids.b1, r1.runId, "src/refunds/email.ts");
    expect((await upload(bob, r1.runId, { kind: "partial", files: [create("src/refunds/email.ts", "// email\n")] })).statusCode).toBe(201);
    await finish(bob, r1.runId, "handoff");
    await patchProject(alice, { share_agent_changes: false });
    const off = await start(alice, ids.a1, { task_id: other });
    expect(off.data.work.changesets).toEqual([]);
    await finish(alice, off.runId, "cancelled");
    await patchProject(alice, { share_agent_changes: true });
    // On again: offered (oldest first, the cancelled run shared nothing).
    const on = await start(alice, ids.a1, { task_id: other });
    expect((on.data.work.changesets as Array<{ run_id: string }>).map((c) => c.run_id)).toEqual([r1.runId]);
    await finish(alice, on.runId, "cancelled");
  });
});

describe("tenant isolation", () => {
  it("other organisations cannot read or write changesets", async () => {
    const [any] = (await get(alice, "/changesets?limit=1")).json().data as Array<{ changeset_id: string }>;
    expect((await get(eve, `/changesets/${any!.changeset_id}`)).statusCode).toBe(404);
    expect((await get(eve, "/changesets")).statusCode).toBe(404);

    const mine = await withTenantTx(h.db.db, { orgIds: [alice.orgId], userId: alice.userId }, async (tx) => ({
      sets: await tx.select({ id: runChangesets.id }).from(runChangesets),
      files: await tx.select({ id: runChangesetFiles.changesetId }).from(runChangesetFiles),
    }));
    expect(mine.sets.length).toBeGreaterThan(0);
    expect(mine.files.length).toBeGreaterThan(0);
    const theirs = await withTenantTx(h.db.db, { orgIds: [eve.orgId], userId: eve.userId }, async (tx) => ({
      sets: await tx.select({ id: runChangesets.id }).from(runChangesets),
      files: await tx.select({ id: runChangesetFiles.changesetId }).from(runChangesetFiles),
    }));
    expect(theirs).toEqual({ sets: [], files: [] });
    // Writing a file row into another organisation's changeset is refused by the policy itself.
    await expect(
      withTenantTx(h.db.db, { orgIds: [eve.orgId], userId: eve.userId }, (tx) =>
        tx.insert(runChangesetFiles).values({
          changesetId: any!.changeset_id,
          organizationId: alice.orgId,
          path: "src/smuggled.ts",
          op: "create",
          afterSha256: sha("x"),
          size: 1,
        }),
      ),
    ).rejects.toThrow();
  });
});
