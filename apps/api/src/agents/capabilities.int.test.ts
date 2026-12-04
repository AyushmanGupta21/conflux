import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentRuns, agents, createDb, tasks, withTenantTx } from "@conflux/db";
import { TEST_OWNER_URL } from "@conflux/db/testing";
import { createHarness, idemKey, type Harness, type TestUser } from "../testing/harness";
import { FAILED_RETRY_COOLDOWN_MS, MAX_AGENT_CAPABILITIES, MAX_TASK_REQUIREMENTS } from "./capabilities";

/**
 * Slice 8 of docs/plans/multi-device-agents.md: task requirements and capability-aware
 * pickup. Seen live with real models: a QA agent without `fs:write` took an implementation
 * subtask, could not write, failed and stalled the chain. Tasks now say which capabilities
 * they take, devices say which ones their agents have, and `next-task` matches them.
 */
let h: Harness;
let alice: TestUser;
let bob: TestUser;
let eve: TestUser; // another organisation
let projectId: string;
const ids = { dev: "", qa: "", legacy: "" };

const DEV_CAPS = ["fs:read", "fs:write", "exec:run", "git:read"];
const QA_CAPS = ["fs:read", "exec:run", "git:read"];

const api = (suffix: string) => `/api/v1/projects/${projectId}${suffix}`;

async function post(user: TestUser, suffix: string, payload?: Record<string, unknown>) {
  return h.app.inject({ method: "POST", url: api(suffix), headers: user.headers, ...(payload ? { payload } : {}) });
}
async function get(user: TestUser, suffix: string) {
  return h.app.inject({ method: "GET", url: api(suffix), headers: user.headers });
}
async function register(user: TestUser, device: string, local: string, name: string, capabilities?: unknown) {
  return post(user, "/agents", { client_agent_id: local, device_id: device, name, role: "general", ...(capabilities !== undefined ? { capabilities } : {}) });
}
async function createTask(user: TestUser, title: string, extra: Record<string, unknown> = {}) {
  const res = await h.app.inject({
    method: "POST",
    url: api("/tasks"),
    headers: { ...user.headers, "idempotency-key": idemKey() },
    payload: { title, ...extra },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().data as { task_id: string; required_capabilities: string[]; version: number };
}
async function subtasks(user: TestUser, work: string, list: Array<Record<string, unknown>>, agentId?: string) {
  const res = await post(user, `/tasks/${work}/subtasks`, { ...(agentId ? { agent_id: agentId } : {}), subtasks: list });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json().data.subtasks as Array<{ task_id: string; required_capabilities: string[] }>).map((t) => t.task_id);
}
const ownerOf = (agentId: string) => (agentId === ids.dev ? alice : bob);
async function nextTask(agentId: string) {
  const res = await post(ownerOf(agentId), `/agents/${agentId}/next-task`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().data as { run: { run_id: string } | null; task: { task_id: string } | null; waiting_on: Array<{ task_id: string }> };
}
/** Each test starts with every agent idle and nothing in the queue. */
async function reset() {
  const runs = (await get(alice, "/agent-runs?status=running")).json().data as Array<{ run_id: string; agent_id: string }>;
  for (const run of runs) await post(ownerOf(run.agent_id), `/agent-runs/${run.run_id}/finish`, { outcome: "cancelled" });
  for (const status of ["ready", "in_progress"]) {
    const open = (await get(alice, `/tasks?status=${status}&limit=100`)).json().data as Array<{ task_id: string; version: number }>;
    for (const t of open) {
      await h.app.inject({
        method: "PATCH",
        url: api(`/tasks/${t.task_id}`),
        headers: { ...alice.headers, "if-match": `"${t.version}"`, "idempotency-key": idemKey() },
        payload: { status: "cancelled" },
      });
    }
  }
}

beforeAll(async () => {
  h = await createHarness();
  alice = await h.signUp("Alice");
  bob = await h.signUp("Bob");
  eve = await h.signUp("Eve");
  projectId = (await h.app.inject({ method: "POST", url: "/api/v1/projects", headers: { ...alice.headers, "idempotency-key": idemKey() }, payload: { name: "Shop" } })).json()
    .data.project_id as string;
  await h.addMember(alice, projectId, bob, "developer");
  ids.dev = (await register(alice, "alice-laptop", "agent-1", "Dev Agent", DEV_CAPS)).json().data.agent_id;
  ids.qa = (await register(bob, "bob-desktop", "agent-1", "QA Agent", QA_CAPS)).json().data.agent_id;
  // A desktop from before this change: registers without capabilities.
  ids.legacy = (await register(bob, "bob-desktop", "agent-2", "Old Agent")).json().data.agent_id;
});

afterAll(async () => {
  await h?.close();
});

describe("agent capabilities in the registry", () => {
  it("registration stores the declared capabilities (known ones, sorted, unique); omitting them leaves them as they are", async () => {
    const agentsNow = (await get(bob, "/agents")).json().data as Array<{ agent_id: string; capabilities: string[] | null }>;
    expect(agentsNow.find((a) => a.agent_id === ids.dev)!.capabilities).toEqual(["exec:run", "fs:read", "fs:write", "git:read"]);
    expect(agentsNow.find((a) => a.agent_id === ids.qa)!.capabilities).toEqual(["exec:run", "fs:read", "git:read"]);
    expect(agentsNow.find((a) => a.agent_id === ids.legacy)!.capabilities).toBeNull();

    // A capability this server does not know (a newer desktop) is accepted and not stored.
    const tmp = await register(alice, "alice-laptop", "agent-9", "Scratch Agent", ["fs:read", "net:fetch", "fs:read"]);
    expect(tmp.statusCode).toBe(201);
    expect(tmp.json().data.capabilities).toEqual(["fs:read"]);
    // Re-registering without the field keeps them; with it, replaces them.
    const kept = await register(alice, "alice-laptop", "agent-9", "Scratch Agent");
    expect(kept.statusCode).toBe(200);
    expect(kept.json().data.capabilities).toEqual(["fs:read"]);
    const replaced = await register(alice, "alice-laptop", "agent-9", "Scratch Agent", ["git:write", "fs:write"]);
    expect(replaced.json().data.capabilities).toEqual(["fs:write", "git:write"]);
    const none = await register(alice, "alice-laptop", "agent-9", "Scratch Agent", []);
    expect(none.json().data.capabilities).toEqual([]);

    // Malformed or too many: refused, nothing changes.
    for (const bad of [["FS WRITE"], ["fs:write; rm -rf /"], [""], "fs:write", [42], Array.from({ length: MAX_AGENT_CAPABILITIES + 1 }, () => "fs:read")]) {
      const res = await register(alice, "alice-laptop", "agent-9", "Scratch Agent", bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect((await register(alice, "alice-laptop", "agent-9", "Scratch Agent")).json().data.capabilities).toEqual([]);
  });
});

describe("task requirements", () => {
  it("subtasks, tasks and agent plans carry a validated requirement; task reads include it", async () => {
    await reset();
    const work = await createTask(alice, "Add order discounts");
    expect(work.required_capabilities).toEqual([]);
    const res = await post(alice, `/tasks/${work.task_id}/subtasks`, {
      subtasks: [
        { title: "Implement discounts", required_capabilities: ["fs:write", "fs:read", "fs:write"] },
        { title: "Review discounts", required_capabilities: ["fs:read"] },
        { title: "Anything" },
      ],
    });
    expect(res.statusCode, res.body).toBe(201);
    const made = res.json().data.subtasks as Array<{ task_id: string; required_capabilities: string[] }>;
    expect(made.map((t) => t.required_capabilities)).toEqual([["fs:read", "fs:write"], ["fs:read"], []]);
    // Single read and list include it.
    expect((await get(bob, `/tasks/${made[0]!.task_id}`)).json().data.required_capabilities).toEqual(["fs:read", "fs:write"]);
    const listed = (await get(bob, "/tasks?limit=100")).json().data as Array<{ task_id: string; required_capabilities: string[] }>;
    expect(listed.find((t) => t.task_id === made[1]!.task_id)!.required_capabilities).toEqual(["fs:read"]);
    expect(listed.every((t) => Array.isArray(t.required_capabilities))).toBe(true);

    // Unknown capabilities, too many, wrong types: 400, nothing written.
    for (const bad of [["net:fetch"], ["fs:write", "rm -rf"], "fs:write", Array.from({ length: MAX_TASK_REQUIREMENTS + 1 }, () => "fs:read")]) {
      const r = await post(alice, `/tasks/${work.task_id}/subtasks`, { subtasks: [{ title: "x", required_capabilities: bad }] });
      expect(r.statusCode, JSON.stringify(bad)).toBe(400);
    }
    const after = (await get(alice, "/tasks?limit=100")).json().data as Array<{ parent_task_id: string | null }>;
    expect(after.filter((t) => t.parent_task_id === work.task_id)).toHaveLength(3);

    // A plain task takes one on create, and people can change it.
    const plain = await createTask(alice, "Fix the build", { status: "ready", required_capabilities: ["exec:run"] });
    expect(plain.required_capabilities).toEqual(["exec:run"]);
    expect((await h.app.inject({ method: "POST", url: api("/tasks"), headers: { ...alice.headers, "idempotency-key": idemKey() }, payload: { title: "x", required_capabilities: ["sudo"] } })).statusCode).toBe(400);
    const patched = await h.app.inject({
      method: "PATCH",
      url: api(`/tasks/${plain.task_id}`),
      headers: { ...alice.headers, "if-match": `"${plain.version}"`, "idempotency-key": idemKey() },
      payload: { required_capabilities: ["exec:run", "fs:write"] },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json().data.required_capabilities).toEqual(["exec:run", "fs:write"]);

    // An agent's plan (team_plan) may set it too, validated the same way.
    const planned = await createTask(alice, "Coupons", { status: "ready" });
    const run = (await post(alice, "/agent-runs", { agent_id: ids.dev, task_id: planned.task_id })).json().data.run.run_id as string;
    const byAgent = await post(alice, `/tasks/${planned.task_id}/subtasks`, {
      agent_id: ids.dev,
      subtasks: [{ title: "Coupon model", required_capabilities: ["fs:write"] }, { title: "Review coupons", required_capabilities: ["fs:read"], depends_on: [0] }],
    });
    expect(byAgent.statusCode, byAgent.body).toBe(201);
    expect((byAgent.json().data.subtasks as Array<{ required_capabilities: string[] }>).map((t) => t.required_capabilities)).toEqual([["fs:write"], ["fs:read"]]);
    const badPlan = await post(alice, `/tasks/${planned.task_id}/subtasks`, { agent_id: ids.dev, subtasks: [{ title: "x", required_capabilities: ["shell:root"] }] });
    expect(badPlan.statusCode).toBe(400);
    await post(alice, `/agent-runs/${run}/finish`, { outcome: "cancelled" });
  });

  it("a subtask is not kept for an agent that could never take it", async () => {
    await reset();
    const work = await createTask(alice, "Assigned work");
    const res = await post(alice, `/tasks/${work.task_id}/subtasks`, {
      subtasks: [{ title: "Implement", required_capabilities: ["fs:write"], assignee_agent_id: ids.qa }],
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details).toMatchObject({ reason: "capability_mismatch", agent_id: ids.qa, missing_capabilities: ["fs:write"] });
    // A capable assignee, or one that declared nothing, is fine.
    await subtasks(alice, work.task_id, [
      { title: "Implement", required_capabilities: ["fs:write"], assignee_agent_id: ids.dev },
      { title: "Implement more", required_capabilities: ["fs:write"], assignee_agent_id: ids.legacy },
    ]);
  });
});

describe("capability-aware pickup", () => {
  it("next-task only offers work the agent can do: the QA agent never gets the implement subtask, it gets the review", async () => {
    await reset();
    const work = await createTask(alice, "Add refunds", { status: "ready" });
    const [implement, review] = await subtasks(alice, work.task_id, [
      { title: "Implement refunds", priority: "urgent", required_capabilities: ["fs:read", "fs:write"] },
      { title: "Review refunds", priority: "low", required_capabilities: ["fs:read"] },
    ]);
    // The urgent implement subtask comes first in the queue, but the QA agent cannot write.
    const qa = await nextTask(ids.qa);
    expect(qa.task!.task_id).toBe(review);
    await post(bob, `/agent-runs/${qa.run!.run_id}/finish`, { outcome: "completed" });
    // Nothing else it can do: no task, and the implement subtask is not offered.
    const qaAgain = await nextTask(ids.qa);
    expect(qaAgain.task).toBeNull();
    expect(qaAgain.waiting_on).toEqual([]);
    const stillReady = (await get(alice, `/tasks/${implement}`)).json().data;
    expect(stillReady).toMatchObject({ status: "ready", assignee: null });
    // The dev agent takes it.
    const dev = await nextTask(ids.dev);
    expect(dev.task!.task_id).toBe(implement);
    await post(alice, `/agent-runs/${dev.run!.run_id}/finish`, { outcome: "completed" });
  });

  it("waiting_on lists only tasks the agent could take once their dependencies finish", async () => {
    await reset();
    const work = await createTask(alice, "Add invoices", { status: "ready" });
    const [schema, implement, review] = await subtasks(alice, work.task_id, [
      { title: "Invoice schema", required_capabilities: ["fs:write"] },
      { title: "Invoice endpoint", required_capabilities: ["fs:write"], depends_on: [0] },
      { title: "Review invoices", required_capabilities: ["fs:read"], depends_on: [0] },
    ]);
    const dev = await nextTask(ids.dev);
    expect(dev.task!.task_id).toBe(schema);
    const qa = await nextTask(ids.qa);
    expect(qa.task).toBeNull();
    expect(qa.waiting_on.map((w) => w.task_id)).toEqual([review]);
    // An agent that declared no capabilities could take either (backward compatible).
    const legacy = await nextTask(ids.legacy);
    expect(legacy.task).toBeNull();
    expect(legacy.waiting_on.map((w) => w.task_id).sort()).toEqual([implement, review].sort());
    await post(alice, `/agent-runs/${dev.run!.run_id}/finish`, { outcome: "completed" });
  });

  it("an explicit start of a task the agent cannot do is a 409 capability_mismatch; capable agents can still pick it up", async () => {
    await reset();
    const task = await createTask(alice, "Rewrite the cart", { status: "ready", required_capabilities: ["fs:write", "git:write"] });
    const refused = await post(bob, "/agent-runs", { agent_id: ids.qa, task_id: task.task_id });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.details).toEqual({
      reason: "capability_mismatch",
      missing_capabilities: ["fs:write", "git:write"],
      required_capabilities: ["fs:write", "git:write"],
    });
    // Nothing changed: no run, the task is still ready and unassigned.
    expect((await get(bob, `/agent-runs?task_id=${task.task_id}`)).json().data).toEqual([]);
    expect((await get(bob, `/tasks/${task.task_id}`)).json().data).toMatchObject({ status: "ready", assignee: null, version: task.version });
    // The dev agent lacks git:write too.
    const devRefused = await post(alice, "/agent-runs", { agent_id: ids.dev, task_id: task.task_id });
    expect(devRefused.json().error.details.missing_capabilities).toEqual(["git:write"]);

    // Lower the requirement: the dev agent picks it up explicitly; a retried start is idempotent.
    const current = (await get(alice, `/tasks/${task.task_id}`)).json().data as { version: number };
    await h.app.inject({
      method: "PATCH",
      url: api(`/tasks/${task.task_id}`),
      headers: { ...alice.headers, "if-match": `"${current.version}"`, "idempotency-key": idemKey() },
      payload: { required_capabilities: ["fs:write"] },
    });
    const started = await post(alice, "/agent-runs", { agent_id: ids.dev, task_id: task.task_id });
    expect(started.statusCode, started.body).toBe(201);
    const retried = await post(alice, "/agent-runs", { agent_id: ids.dev, task_id: task.task_id });
    expect(retried.json().data.run.run_id).toBe(started.json().data.run.run_id);
    await post(alice, `/agent-runs/${started.json().data.run.run_id}/finish`, { outcome: "completed" });
  });

  it("agents without declared capabilities match every task; declared-empty agents only unrestricted ones", async () => {
    await reset();
    const implement = await createTask(alice, "Implement search", { status: "ready", required_capabilities: ["fs:write", "exec:run"] });
    const legacy = await nextTask(ids.legacy);
    expect(legacy.task!.task_id).toBe(implement.task_id);
    await post(bob, `/agent-runs/${legacy.run!.run_id}/finish`, { outcome: "completed" });
    // Explicit start works for it too.
    const other = await createTask(alice, "Implement filters", { status: "ready", required_capabilities: ["git:write"] });
    const started = await post(bob, "/agent-runs", { agent_id: ids.legacy, task_id: other.task_id });
    expect(started.statusCode).toBe(201);
    await post(bob, `/agent-runs/${started.json().data.run.run_id}/finish`, { outcome: "completed" });

    // Declared, but empty: only tasks without a requirement.
    const empty = (await register(bob, "bob-desktop", "agent-3", "Chat Agent", [])).json().data.agent_id as string;
    await createTask(alice, "Write more code", { status: "ready", required_capabilities: ["fs:write"] });
    const free = await createTask(alice, "Say hello", { status: "ready" });
    const got = (await post(bob, `/agents/${empty}/next-task`)).json().data;
    expect(got.task.task_id).toBe(free.task_id);
    await post(bob, `/agent-runs/${got.run.run_id}/finish`, { outcome: "completed" });
    expect((await post(bob, `/agents/${empty}/next-task`)).json().data.task).toBeNull();
  });
});

describe("a failed task goes to other agents first", () => {
  it("the failing agent does not get it back from next-task during the cool-down; others do; Pick up still works", async () => {
    await reset();
    const task = await createTask(alice, "Migrate the orders table", { status: "ready" });
    const first = await nextTask(ids.dev);
    expect(first.task!.task_id).toBe(task.task_id);
    await post(alice, `/agent-runs/${first.run!.run_id}/finish`, { outcome: "failed", summary: "The model could not write the migration." });
    // Back in the queue (handed off), but not for the agent that just failed it.
    expect((await get(alice, `/tasks/${task.task_id}`)).json().data).toMatchObject({ status: "ready", assignee: null });
    const again = await nextTask(ids.dev);
    expect(again.task).toBeNull();

    // An explicit Pick up by its owner is still allowed.
    const picked = await post(alice, "/agent-runs", { agent_id: ids.dev, task_id: task.task_id });
    expect(picked.statusCode).toBe(201);
    await post(alice, `/agent-runs/${picked.json().data.run.run_id}/finish`, { outcome: "failed" });

    // Another capable agent gets it, with the handoff.
    const qa = await nextTask(ids.qa);
    expect(qa.task!.task_id).toBe(task.task_id);
    // Cancelling (a person stopped it) does not cool the QA agent down.
    await post(bob, `/agent-runs/${qa.run!.run_id}/finish`, { outcome: "cancelled" });
    expect((await nextTask(ids.dev)).task).toBeNull();

    // Once the cool-down has passed, the failing agent may take it again.
    const owner = createDb(TEST_OWNER_URL, { max: 1 });
    try {
      await owner.db
        .update(agentRuns)
        .set({ endedAt: new Date(Date.now() - FAILED_RETRY_COOLDOWN_MS - 1000) })
        .where(and(eq(agentRuns.agentId, ids.dev), eq(agentRuns.taskId, task.task_id), eq(agentRuns.status, "failed")));
    } finally {
      await owner.close();
    }
    const later = await nextTask(ids.dev);
    expect(later.task!.task_id).toBe(task.task_id);
    await post(alice, `/agent-runs/${later.run!.run_id}/finish`, { outcome: "completed" });
  });
});

describe("row-level security is unchanged", () => {
  it("another organisation cannot read or change agents' capabilities or tasks' requirements", async () => {
    const mine = await withTenantTx(h.db.db, { orgIds: [alice.orgId], userId: alice.userId }, (tx) =>
      tx.select({ id: agents.id, capabilities: agents.capabilities }).from(agents).where(eq(agents.id, ids.dev)),
    );
    expect(mine).toEqual([{ id: ids.dev, capabilities: ["exec:run", "fs:read", "fs:write", "git:read"] }]);
    const theirs = await withTenantTx(h.db.db, { orgIds: [eve.orgId], userId: eve.userId }, (tx) => tx.select({ id: agents.id }).from(agents));
    expect(theirs).toEqual([]);
    expect(await withTenantTx(h.db.db, { orgIds: [eve.orgId], userId: eve.userId }, (tx) => tx.select({ id: tasks.id }).from(tasks))).toEqual([]);
    // Updates from another organisation touch nothing.
    const changed = await withTenantTx(h.db.db, { orgIds: [eve.orgId], userId: eve.userId }, (tx) =>
      tx.update(agents).set({ capabilities: ["fs:write"] }).where(eq(agents.id, ids.qa)).returning({ id: agents.id }),
    );
    expect(changed).toEqual([]);
    const cleared = await withTenantTx(h.db.db, { orgIds: [eve.orgId], userId: eve.userId }, (tx) =>
      tx.update(tasks).set({ requiredCapabilities: [] }).returning({ id: tasks.id }),
    );
    expect(cleared).toEqual([]);
    // And through the API: Eve cannot see the project's agents or drive them.
    expect((await get(eve, "/agents")).statusCode).toBe(404);
    expect((await post(eve, `/agents/${ids.qa}/next-task`)).statusCode).toBe(404);
  });
});

describe("starting a run is idempotent with a key (a device retrying a lost answer)", () => {
  it("the same key returns the same run and creates no second task; another key is a new start", async () => {
    await reset();
    const key = idemKey();
    const start = () =>
      h.app.inject({ method: "POST", url: api("/agent-runs"), headers: { ...alice.headers, "idempotency-key": key }, payload: { agent_id: ids.dev, title: "Get to know the shop repo" } });
    const first = await start();
    expect(first.statusCode, first.body).toBe(201);
    const again = await start();
    expect(again.statusCode).toBe(201);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.json().data.run.run_id).toBe(first.json().data.run.run_id);
    const titled = ((await get(alice, "/tasks?limit=200")).json().data as Array<{ title: string }>).filter((t) => t.title === "Get to know the shop repo");
    expect(titled).toHaveLength(1);
    // The same key with a different body is refused, not replayed.
    const other = await h.app.inject({ method: "POST", url: api("/agent-runs"), headers: { ...alice.headers, "idempotency-key": key }, payload: { agent_id: ids.dev, title: "Something else" } });
    expect(other.statusCode).toBeGreaterThanOrEqual(400);
    await post(alice, `/agent-runs/${first.json().data.run.run_id}/finish`, { outcome: "completed" });
  });
});
