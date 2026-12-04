import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, createDb, projectEvents } from "@conflux/db";
import { TEST_OWNER_URL } from "@conflux/db/testing";
import { createHarness, idemKey, type Harness, type TestUser } from "../testing/harness";

/**
 * The multi-device scenario from docs/plans/multi-device-agents.md: Alice runs two agents
 * on her laptop, Bob runs two on his; all four coordinate through this API.
 */
let h: Harness;
let alice: TestUser;
let bob: TestUser;
let eve: TestUser;
let projectId: string;
const ids = { a1: "", a2: "", b1: "", b2: "" };

const api = (suffix: string) => `/api/v1/projects/${projectId}${suffix}`;

async function post(user: TestUser, suffix: string, payload?: Record<string, unknown>) {
  return h.app.inject({ method: "POST", url: api(suffix), headers: user.headers, ...(payload ? { payload } : {}) });
}
async function get(user: TestUser, suffix: string) {
  return h.app.inject({ method: "GET", url: api(suffix), headers: user.headers });
}
async function register(user: TestUser, device: string, local: string, name: string) {
  const res = await post(user, "/agents", { client_agent_id: local, device_id: device, name, role: "backend" });
  expect([200, 201]).toContain(res.statusCode);
  return res.json().data.agent_id as string;
}
async function readyTask(title: string, priority = "medium") {
  const res = await h.app.inject({
    method: "POST",
    url: api("/tasks"),
    headers: { ...alice.headers, "idempotency-key": idemKey() },
    payload: { title, status: "ready", priority },
  });
  expect(res.statusCode).toBe(201);
  return res.json().data.task_id as string;
}
async function events(): Promise<string[]> {
  const owner = createDb(TEST_OWNER_URL, { max: 1 });
  try {
    const rows = await owner.db.select({ t: projectEvents.eventType }).from(projectEvents).where(eq(projectEvents.projectId, projectId)).orderBy(asc(projectEvents.sequence));
    return rows.map((r) => r.t);
  } finally {
    await owner.close();
  }
}
/** Simulates a device that stopped sending heartbeats (laptop closed, crash, network gone). */
async function goStale(agentId: string) {
  const owner = createDb(TEST_OWNER_URL, { max: 1 });
  try {
    await owner.db.update(agents).set({ lastHeartbeatAt: new Date(Date.now() - 10 * 60_000) }).where(eq(agents.id, agentId));
  } finally {
    await owner.close();
  }
}
/** Each test starts with every agent idle. */
async function finishAll() {
  const runs = (await get(alice, "/agent-runs?status=running")).json().data as Array<{ run_id: string; agent_id: string }>;
  for (const run of runs) {
    const owner = [ids.a1, ids.a2].includes(run.agent_id) ? alice : bob;
    await post(owner, `/agent-runs/${run.run_id}/finish`, { outcome: "cancelled" });
  }
}

/**
 * Cancels every task still waiting in the ready queue. Runs that earlier tests stopped hand
 * their tasks back to the queue (by design), so a test that asserts which task `next-task`
 * picks must start from an empty queue.
 */
async function clearQueue() {
  const ready = (await get(alice, "/tasks?status=ready&limit=100")).json().data as Array<{ task_id: string; version: number }>;
  for (const t of ready) {
    const res = await h.app.inject({
      method: "PATCH",
      url: api(`/tasks/${t.task_id}`),
      headers: { ...alice.headers, "if-match": `"${t.version}"`, "idempotency-key": idemKey() },
      payload: { status: "cancelled" },
    });
    expect(res.statusCode).toBe(200);
  }
  expect((await get(alice, "/tasks?status=ready")).json().data).toHaveLength(0);
}

beforeAll(async () => {
  h = await createHarness();
  alice = await h.signUp("Alice");
  bob = await h.signUp("Bob");
  eve = await h.signUp("Eve");
  projectId = (
    await h.app.inject({ method: "POST", url: "/api/v1/projects", headers: { ...alice.headers, "idempotency-key": idemKey() }, payload: { name: "Team" } })
  ).json().data.project_id;
  await h.addMember(alice, projectId, bob, "developer");
  ids.a1 = await register(alice, "alice-laptop", "agent-1", "Backend Agent");
  ids.a2 = await register(alice, "alice-laptop", "agent-2", "Frontend Agent");
  ids.b1 = await register(bob, "bob-desktop", "agent-1", "QA Agent");
  ids.b2 = await register(bob, "bob-desktop", "agent-2", "Docs Agent");
});

afterAll(async () => {
  await h?.close();
});

describe("agent registry", () => {
  it("lists every member's agents with owner and liveness; registration is idempotent", async () => {
    const again = await post(alice, "/agents", { client_agent_id: "agent-1", device_id: "alice-laptop", name: "Backend Agent", role: "backend" });
    expect(again.statusCode).toBe(200);
    expect(again.json().data.agent_id).toBe(ids.a1);

    const list = (await get(bob, "/agents")).json().data as Array<{ agent_id: string; owner: { user_id: string }; online: boolean; status: string }>;
    expect(list.map((a) => a.agent_id).sort()).toEqual([ids.a1, ids.a2, ids.b1, ids.b2].sort());
    expect(list.find((a) => a.agent_id === ids.a1)!.owner.user_id).toBe(alice.userId);
    expect(list.every((a) => a.online && a.status === "idle")).toBe(true);
  });

  it("only the owner can drive an agent; non-members see nothing", async () => {
    expect((await post(bob, `/agents/${ids.a1}/heartbeat`, {})).statusCode).toBe(403);
    expect((await post(bob, "/agent-runs", { agent_id: ids.a1, title: "Hijack" })).statusCode).toBe(403);
    expect((await get(eve, "/agents")).statusCode).toBe(404);
    expect((await post(eve, "/agents", { client_agent_id: "x", device_id: "y", name: "Spy", role: "x" })).statusCode).toBe(404);
  });
});

describe("file claims across devices", () => {
  it("an agent on another device cannot edit a file another live agent is editing, until it is released", async () => {
    await finishAll();
    const aliceRun = await post(alice, "/agent-runs", { agent_id: ids.a1, title: "Add orders endpoint" });
    expect(aliceRun.statusCode).toBe(201);
    const runA = aliceRun.json().data.run.run_id as string;
    const bobRun = await post(bob, "/agent-runs", { agent_id: ids.b1, title: "Test orders endpoint" });
    const runB = bobRun.json().data.run.run_id as string;

    expect((await post(alice, "/claims", { agent_id: ids.a1, run_id: runA, resource_type: "file", resource_key: "src/orders.ts" })).statusCode).toBe(201);
    // Re-claiming your own file refreshes it.
    expect((await post(alice, "/claims", { agent_id: ids.a1, run_id: runA, resource_type: "file", resource_key: "./src/orders.ts" })).statusCode).toBe(200);

    const clash = await post(bob, "/claims", { agent_id: ids.b1, run_id: runB, resource_type: "file", resource_key: "src/orders.ts" });
    expect(clash.statusCode).toBe(409);
    const holder = clash.json().error.details.holder;
    expect(holder).toMatchObject({ agent_id: ids.a1, agent_name: "Backend Agent", owner_user_id: alice.userId, owner_name: "Alice", task_title: "Add orders endpoint" });

    const claims = (await get(bob, "/claims")).json().data as Array<{ resource_key: string; agent: { agent_id: string } }>;
    expect(claims).toEqual([expect.objectContaining({ resource_key: "src/orders.ts", agent: expect.objectContaining({ agent_id: ids.a1 }) })]);

    // Absolute paths and traversal never reach the server.
    expect((await post(alice, "/claims", { agent_id: ids.a1, run_id: runA, resource_type: "file", resource_key: "C:/Users/x/secret" })).statusCode).toBe(400);
    expect((await post(alice, "/claims", { agent_id: ids.a1, run_id: runA, resource_type: "file", resource_key: "../outside.ts" })).statusCode).toBe(400);

    expect((await post(alice, `/agent-runs/${runA}/finish`, { outcome: "completed", summary: "Endpoint added" })).statusCode).toBe(200);
    expect((await post(bob, "/claims", { agent_id: ids.b1, run_id: runB, resource_type: "file", resource_key: "src/orders.ts" })).statusCode).toBe(201);
    await post(bob, `/agent-runs/${runB}/finish`, { outcome: "completed" });
  });

  it("claim keys conflict case-insensitively (one file on Windows and macOS) and keep the key as given", async () => {
    await finishAll();
    const runA = (await post(alice, "/agent-runs", { agent_id: ids.a1, title: "Rename the Payments module" })).json().data.run.run_id as string;
    const runB = (await post(bob, "/agent-runs", { agent_id: ids.b1, title: "Test the payments module" })).json().data.run.run_id as string;

    const first = await post(alice, "/claims", { agent_id: ids.a1, run_id: runA, resource_type: "file", resource_key: "src/Payments/Index.ts" });
    expect(first.statusCode).toBe(201);
    expect(first.json().data.resource_key).toBe("src/Payments/Index.ts");

    // Another casing of the same file is the same claim: refused, naming the holder.
    for (const key of ["src/payments/index.ts", "SRC/PAYMENTS/INDEX.TS", "./src/payments/Index.ts"]) {
      const clash = await post(bob, "/claims", { agent_id: ids.b1, run_id: runB, resource_type: "file", resource_key: key });
      expect(clash.statusCode, key).toBe(409);
      expect(clash.json().error.details).toMatchObject({ reason: "claimed", holder: { agent_id: ids.a1, agent_name: "Backend Agent" } });
    }
    // The holder re-claiming in another casing refreshes its own claim (no second row).
    const again = await post(alice, "/claims", { agent_id: ids.a1, run_id: runA, resource_type: "file", resource_key: "src/payments/index.ts" });
    expect(again.statusCode).toBe(200);
    expect(again.json().data.claim_id).toBe(first.json().data.claim_id);
    expect(again.json().data.resource_key).toBe("src/Payments/Index.ts");
    const listed = (await get(bob, "/claims")).json().data as Array<{ resource_key: string; agent: { agent_id: string } }>;
    expect(listed.filter((c) => c.resource_key.toLowerCase() === "src/payments/index.ts")).toEqual([
      expect.objectContaining({ resource_key: "src/Payments/Index.ts", agent: expect.objectContaining({ agent_id: ids.a1 }) }),
    ]);

    // A different file is still free, and after the holder finishes, the other casing is free too.
    expect((await post(bob, "/claims", { agent_id: ids.b1, run_id: runB, resource_type: "file", resource_key: "src/payments/index.test.ts" })).statusCode).toBe(201);
    await post(alice, `/agent-runs/${runA}/finish`, { outcome: "completed" });
    const freed = await post(bob, "/claims", { agent_id: ids.b1, run_id: runB, resource_type: "file", resource_key: "src/payments/index.ts" });
    expect(freed.statusCode).toBe(201);
    expect(freed.json().data.resource_key).toBe("src/payments/index.ts");
    await post(bob, `/agent-runs/${runB}/finish`, { outcome: "completed" });
  });

  it("concurrent claims of one file in different casings: exactly one agent gets it", async () => {
    await finishAll();
    const runA = (await post(alice, "/agent-runs", { agent_id: ids.a1, title: "Edit the readme" })).json().data.run.run_id as string;
    const runB = (await post(bob, "/agent-runs", { agent_id: ids.b1, title: "Proofread the readme" })).json().data.run.run_id as string;
    const results = await Promise.all([
      post(alice, "/claims", { agent_id: ids.a1, run_id: runA, resource_type: "file", resource_key: "README.md" }),
      post(bob, "/claims", { agent_id: ids.b1, run_id: runB, resource_type: "file", resource_key: "readme.md" }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    const active = ((await get(alice, "/claims")).json().data as Array<{ resource_key: string }>).filter((c) => c.resource_key.toLowerCase() === "readme.md");
    expect(active).toHaveLength(1);
    await post(alice, `/agent-runs/${runA}/finish`, { outcome: "completed" });
    await post(bob, `/agent-runs/${runB}/finish`, { outcome: "completed" });
  });

  it("a claim held by an agent whose device went offline does not block anyone", async () => {
    await finishAll();
    const runA = (await post(alice, "/agent-runs", { agent_id: ids.a2, title: "Style the cart" })).json().data.run.run_id as string;
    await post(alice, "/claims", { agent_id: ids.a2, run_id: runA, resource_type: "file", resource_key: "src/cart.css" });
    await goStale(ids.a2);
    const runB = (await post(bob, "/agent-runs", { agent_id: ids.b2, title: "Document the cart" })).json().data.run.run_id as string;
    expect((await post(bob, "/claims", { agent_id: ids.b2, run_id: runB, resource_type: "file", resource_key: "src/cart.css" })).statusCode).toBe(201);
    await post(alice, `/agents/${ids.a2}/heartbeat`, {});
  });
});

describe("task queue, dependencies and handoff", () => {
  it("next-task respects dependencies and priority, and completing a task unblocks its dependents", async () => {
    await finishAll();
    await clearQueue();
    const api1 = await readyTask("Design the payments API", "medium");
    const ui1 = await readyTask("Build the payments screen", "urgent");
    const dep = await post(alice, "/dependencies", { source_task_id: ui1, target_task_id: api1 });
    expect(dep.statusCode).toBe(201);
    expect(dep.json().data.status).toBe("pending");
    expect((await post(alice, "/dependencies", { source_task_id: ui1, target_task_id: api1 })).statusCode).toBe(200);
    expect((await post(alice, "/dependencies", { source_task_id: api1, target_task_id: ui1 })).json().error.details.reason).toBe("cycle");
    expect((await post(alice, "/dependencies", { source_task_id: api1, target_task_id: api1 })).statusCode).toBe(400);

    // The urgent UI task waits on the API, so the first agent gets the API task.
    const first = (await post(alice, `/agents/${ids.a1}/next-task`)).json().data;
    expect(first.task.task_id).toBe(api1);
    expect(first.task.assignee).toEqual({ type: "agent", id: ids.a1 });
    expect(first.task.status).toBe("in_progress");

    // Nothing else is ready for a second agent on another device.
    const none = (await post(bob, `/agents/${ids.b1}/next-task`)).json().data;
    expect(none.task).toBeNull();

    await post(alice, `/agent-runs/${first.run.run_id}/finish`, { outcome: "completed", summary: "API designed" });
    const deps = (await get(bob, "/dependencies")).json().data as Array<{ dependency_id: string; status: string }>;
    expect(deps.find((d) => d.dependency_id === dep.json().data.dependency_id)!.status).toBe("satisfied");

    const second = (await post(bob, `/agents/${ids.b1}/next-task`)).json().data;
    expect(second.task.task_id).toBe(ui1);
    expect(second.blocked_by).toEqual([]);
    await post(bob, `/agent-runs/${second.run.run_id}/finish`, { outcome: "completed" });
  });

  it("an agent that hands off leaves a note, and the next agent picks the task up with it", async () => {
    await finishAll();
    const task = await readyTask("Migrate the orders table", "high");
    const started = (await post(alice, "/agent-runs", { agent_id: ids.a1, task_id: task })).json().data;
    expect((await post(alice, `/agents/${ids.a1}/heartbeat`, { progress_note: "Wrote the migration; backfill script still missing." })).statusCode).toBe(200);
    const finished = await post(alice, `/agent-runs/${started.run.run_id}/finish`, { outcome: "handoff" });
    expect(finished.json().data.status).toBe("handed_off");

    const board = (await h.app.inject({ method: "GET", url: api(`/tasks/${task}`), headers: bob.headers })).json().data;
    expect(board).toMatchObject({ status: "ready", assignee: null });

    const picked = (await post(bob, `/agents/${ids.b2}/next-task`)).json().data;
    expect(picked.task.task_id).toBe(task);
    expect(picked.handoff).toMatchObject({ note: "Wrote the migration; backfill script still missing.", from_agent: { agent_id: ids.a1, name: "Backend Agent" } });
    expect(picked.run.continues_run_id).toBe(started.run.run_id);
    await post(bob, `/agent-runs/${picked.run.run_id}/finish`, { outcome: "completed" });
  });

  it("work from an agent that went offline is handed to the next agent that asks", async () => {
    await finishAll();
    const task = await readyTask("Add rate limiting", "urgent");
    const started = (await post(alice, "/agent-runs", { agent_id: ids.a2, task_id: task })).json().data;
    await post(alice, `/agents/${ids.a2}/heartbeat`, { progress_note: "Limiter middleware written, not wired yet." });

    // While Alice's agent is live, nobody can take its task.
    const taken = await post(bob, "/agent-runs", { agent_id: ids.b1, task_id: task });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error.details.reason).toBe("task_taken");

    await goStale(ids.a2);
    const picked = (await post(bob, `/agents/${ids.b1}/next-task`)).json().data;
    expect(picked.task.task_id).toBe(task);
    expect(picked.handoff).toMatchObject({ status: "abandoned", note: "Limiter middleware written, not wired yet." });

    const list = (await get(bob, "/agents")).json().data as Array<{ agent_id: string; status: string; online: boolean }>;
    expect(list.find((a) => a.agent_id === ids.a2)).toMatchObject({ status: "offline", online: false });
    const runs = (await get(alice, `/agent-runs?task_id=${task}`)).json().data as Array<{ run_id: string; status: string }>;
    expect(runs.find((r) => r.run_id === started.run.run_id)!.status).toBe("abandoned");

    await post(bob, `/agent-runs/${picked.run.run_id}/finish`, { outcome: "completed" });
    await post(alice, `/agents/${ids.a2}/heartbeat`, {});
  });

  it("a waiting agent shows teammates the task it waits to take; starting a run or going idle clears it", async () => {
    await finishAll();
    await clearQueue();
    const first = await readyTask("Write the schema", "high");
    const second = await readyTask("Use the schema", "high");
    expect((await post(alice, "/dependencies", { source_task_id: second, target_task_id: first })).statusCode).toBe(201);
    const started = (await post(alice, `/agents/${ids.a1}/next-task`)).json().data;
    expect(started.task.task_id).toBe(first);

    const waits = (await post(bob, `/agents/${ids.b1}/next-task`)).json().data;
    expect(waits.task).toBeNull();
    expect(waits.waiting_on.map((w: { task_id: string }) => w.task_id)).toEqual([second]);
    const seen = (await get(alice, "/agents")).json().data as Array<{ agent_id: string; status: string; waiting_task_id: string | null }>;
    expect(seen.find((a) => a.agent_id === ids.b1)).toMatchObject({ status: "waiting", waiting_task_id: second });
    expect(seen.filter((a) => a.agent_id !== ids.b1).every((a) => a.waiting_task_id === null)).toBe(true);
    const view = (await get(alice, "/team/view")).json().data as { agents: Array<{ agent_id: string; waiting_task_id: string | null }> };
    expect(view.agents.find((a) => a.agent_id === ids.b1)!.waiting_task_id).toBe(second);

    // Stops waiting (registering again sets it idle): cleared.
    await post(bob, "/agents", { client_agent_id: "agent-1", device_id: "bob-desktop", name: "QA Agent", role: "backend" });
    let b1 = ((await get(alice, "/agents")).json().data as Array<{ agent_id: string; status: string; waiting_task_id: string | null }>).find((a) => a.agent_id === ids.b1)!;
    expect(b1).toMatchObject({ status: "idle", waiting_task_id: null });

    // Waits again, then takes the task once it is ready: cleared by the run start.
    await post(bob, `/agents/${ids.b1}/next-task`);
    await post(alice, `/agent-runs/${started.run.run_id}/finish`, { outcome: "completed", summary: "Schema written." });
    const taken = (await post(bob, `/agents/${ids.b1}/next-task`)).json().data;
    expect(taken.task.task_id).toBe(second);
    b1 = ((await get(alice, "/agents")).json().data as Array<{ agent_id: string; status: string; waiting_task_id: string | null }>).find((a) => a.agent_id === ids.b1)!;
    expect(b1).toMatchObject({ status: "working", waiting_task_id: null });
    await post(bob, `/agent-runs/${taken.run.run_id}/finish`, { outcome: "completed" });
  });

  it("a verifying agent is shown verifying to teammates, stays live and keeps its claims and its task", async () => {
    await finishAll();
    const task = await readyTask("Check the totals", "high");
    const started = (await post(alice, "/agent-runs", { agent_id: ids.a1, task_id: task })).json().data;
    expect((await post(alice, "/claims", { agent_id: ids.a1, run_id: started.run.run_id, resource_type: "file", resource_key: "src/totals.ts" })).statusCode).toBe(201);
    const beat = await post(alice, `/agents/${ids.a1}/heartbeat`, { status: "verifying", progress_note: "Checking the work." });
    expect(beat.statusCode).toBe(200);
    expect(beat.json().data).toMatchObject({ status: "verifying", online: true });
    const seen = (await get(bob, "/agents")).json().data as Array<{ agent_id: string; status: string; online: boolean; current_task_id: string | null }>;
    expect(seen.find((a) => a.agent_id === ids.a1)).toMatchObject({ status: "verifying", online: true, current_task_id: task });
    // Like `working`: its claim still holds and nobody else can take its task.
    expect((await post(bob, "/agent-runs", { agent_id: ids.b1, task_id: task })).json().error.details.reason).toBe("task_taken");
    const bobRun = (await post(bob, "/agent-runs", { agent_id: ids.b1, title: "Totals tests" })).json().data.run.run_id as string;
    const clash = await post(bob, "/claims", { agent_id: ids.b1, run_id: bobRun, resource_type: "file", resource_key: "src/totals.ts" });
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error.details.holder).toMatchObject({ agent_id: ids.a1 });
    await post(bob, `/agent-runs/${bobRun}/finish`, { outcome: "cancelled" });
    // An unknown status is still refused.
    expect((await post(alice, `/agents/${ids.a1}/heartbeat`, { status: "napping" })).statusCode).toBe(400);
    // Done: idle again.
    await post(alice, `/agent-runs/${started.run.run_id}/finish`, { outcome: "completed" });
    const after = (await get(bob, "/agents")).json().data as Array<{ agent_id: string; status: string }>;
    expect(after.find((a) => a.agent_id === ids.a1)!.status).toBe("idle");
  });

  it("an agent runs one task at a time; starting the same task again is idempotent", async () => {
    await finishAll();
    const t1 = await readyTask("One");
    const t2 = await readyTask("Two");
    const first = await post(alice, "/agent-runs", { agent_id: ids.a1, task_id: t1 });
    const retry = await post(alice, "/agent-runs", { agent_id: ids.a1, task_id: t1 });
    expect(retry.json().data.run.run_id).toBe(first.json().data.run.run_id);
    const busy = await post(alice, "/agent-runs", { agent_id: ids.a1, task_id: t2 });
    expect(busy.json().error.details.reason).toBe("agent_busy");
    // Finishing twice is a no-op.
    const runId = first.json().data.run.run_id;
    expect((await post(alice, `/agent-runs/${runId}/finish`, { outcome: "completed" })).statusCode).toBe(200);
    expect((await post(alice, `/agent-runs/${runId}/finish`, { outcome: "failed" })).json().data.status).toBe("completed");
  });

  it("carries the checks a run's device ran to teammates on task.completed, and refuses made-up ones", async () => {
    await finishAll();
    const t = await readyTask("Verified work");
    const runId = (await post(alice, "/agent-runs", { agent_id: ids.a1, task_id: t })).json().data.run.run_id as string;
    // Only known check types, at most 8, nothing else in an entry.
    expect((await post(alice, `/agent-runs/${runId}/finish`, { outcome: "completed", checks: [{ task_type: "deploy", passed: true }] })).statusCode).toBe(400);
    expect((await post(alice, `/agent-runs/${runId}/finish`, { outcome: "completed", checks: [{ task_type: "test", passed: true, note: "x" }] })).statusCode).toBe(400);
    const checks = [
      { task_type: "typecheck", passed: true },
      { task_type: "test", passed: false },
    ];
    expect((await post(alice, `/agent-runs/${runId}/finish`, { outcome: "completed", checks })).statusCode).toBe(200);
    const owner = createDb(TEST_OWNER_URL, { max: 1 });
    try {
      const rows = await owner.db
        .select({ t: projectEvents.eventType, payload: projectEvents.payload })
        .from(projectEvents)
        .where(eq(projectEvents.projectId, projectId))
        .orderBy(asc(projectEvents.sequence));
      const completed = rows.filter((r) => r.t === "task.completed").map((r) => r.payload);
      expect(completed.find((p) => p["task_id"] === t)?.["checks"]).toEqual(checks);
      // A run that reported none says so (null), never an empty "verified".
      expect(completed.filter((p) => p["task_id"] !== t).every((p) => p["checks"] === null || p["checks"] === undefined)).toBe(true);
    } finally {
      await owner.close();
    }
  });

  it("records every coordination step as a durable project event", async () => {
    const types = new Set(await events());
    for (const t of ["agent.created", "agent.started", "task.claimed", "claim.created", "task.completed", "dependency.created", "dependency.resolved", "task.handoff"]) {
      expect(types, t).toContain(t);
    }
  });
});
