import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentMessages, createDb, projectEvents, withTenantTx } from "@conflux/db";
import { TEST_OWNER_URL } from "@conflux/db/testing";
import { createHarness, idemKey, type Harness, type TestUser } from "../testing/harness";
import { MAX_AGENT_MESSAGES_PER_RUN, MAX_MESSAGES_PER_MINUTE } from "./workRoutes";

/**
 * Slice 6 of docs/plans/multi-device-agents.md: agents of different members working on one
 * piece of work. Alice and Bob each run two agents; "Add order discounts" is split into
 * subtasks that wait on each other; downstream agents get the upstream results; agents leave
 * each other messages.
 */
let h: Harness;
let alice: TestUser;
let bob: TestUser;
let vera: TestUser; // viewer (member role: may read tasks, not write them)
let eve: TestUser; // another organisation
let projectId: string;
let otherProjectId: string;
const ids = { a1: "", a2: "", b1: "", b2: "" };

const api = (suffix: string, project = projectId) => `/api/v1/projects/${project}${suffix}`;

async function post(user: TestUser, suffix: string, payload?: Record<string, unknown>, project = projectId) {
  return h.app.inject({ method: "POST", url: api(suffix, project), headers: user.headers, ...(payload ? { payload } : {}) });
}
async function get(user: TestUser, suffix: string, project = projectId) {
  return h.app.inject({ method: "GET", url: api(suffix, project), headers: user.headers });
}
async function register(user: TestUser, device: string, local: string, name: string) {
  const res = await post(user, "/agents", { client_agent_id: local, device_id: device, name, role: "backend" });
  expect([200, 201]).toContain(res.statusCode);
  return res.json().data.agent_id as string;
}
async function createTask(user: TestUser, title: string, extra: Record<string, unknown> = {}, project = projectId) {
  const res = await h.app.inject({
    method: "POST",
    url: api("/tasks", project),
    headers: { ...user.headers, "idempotency-key": idemKey() },
    payload: { title, ...extra },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().data.task_id as string;
}
async function events(): Promise<Array<{ type: string; payload: Record<string, unknown> }>> {
  const owner = createDb(TEST_OWNER_URL, { max: 1 });
  try {
    const rows = await owner.db
      .select({ t: projectEvents.eventType, p: projectEvents.payload })
      .from(projectEvents)
      .where(eq(projectEvents.projectId, projectId))
      .orderBy(asc(projectEvents.sequence));
    return rows.map((r) => ({ type: r.t, payload: r.p }));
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
async function clearQueue() {
  const ready = (await get(alice, "/tasks?status=ready&limit=100")).json().data as Array<{ task_id: string; version: number }>;
  for (const t of ready) {
    await h.app.inject({
      method: "PATCH",
      url: api(`/tasks/${t.task_id}`),
      headers: { ...alice.headers, "if-match": `"${t.version}"`, "idempotency-key": idemKey() },
      payload: { status: "cancelled" },
    });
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
  ids.a1 = await register(alice, "alice-laptop", "agent-1", "Types Agent");
  ids.a2 = await register(alice, "alice-laptop", "agent-2", "UI Agent");
  ids.b1 = await register(bob, "bob-desktop", "agent-1", "API Agent");
  ids.b2 = await register(bob, "bob-desktop", "agent-2", "Test Agent");
});

afterAll(async () => {
  await h?.close();
});

describe("a work item split into subtasks", () => {
  it("people add subtasks that wait on each other; next-task follows the order and skips the work item itself", async () => {
    await finishAll();
    await clearQueue();
    const work = await createTask(alice, "Add order discounts", { status: "ready", description: "Percent and fixed discounts on orders." });
    const res = await post(alice, `/tasks/${work}/subtasks`, {
      subtasks: [
        { title: "Add the discount types", priority: "high" },
        { title: "Add the discount API", depends_on: [0], assignee_agent_id: ids.b1 },
        { title: "Show discounts in the cart", depends_on: [1], priority: "high" },
        { title: "Test the discount API", depends_on: [1], assignee_agent_id: ids.b2 },
      ],
    });
    expect(res.statusCode, res.body).toBe(201);
    const data = res.json().data;
    const [types, apiTask, ui, tests] = (data.subtasks as Array<{ task_id: string; parent_task_id: string; status: string; created_by: { type: string } }>).map(
      (t) => {
        expect(t).toMatchObject({ parent_task_id: work, status: "ready", created_by: { type: "human" } });
        return t.task_id;
      },
    );
    expect(data.dependencies).toHaveLength(3);
    expect((data.subtasks as Array<{ assignee: unknown }>)[1]!.assignee).toEqual({ type: "agent", id: ids.b1 });

    // The work item is a container: no agent takes it while it has open subtasks. The API
    // subtask is kept for Bob's API agent; the UI waits. Alice's agent gets the types first.
    const first = (await post(alice, `/agents/${ids.a1}/next-task`)).json().data;
    expect(first.task.task_id).toBe(types);
    // The start response describes the shared work around the task.
    expect(first.work.work_item).toMatchObject({ task_id: work, title: "Add order discounts", description: "Percent and fixed discounts on orders." });
    expect((first.work.siblings as Array<{ task_id: string }>).map((s) => s.task_id)).toEqual([apiTask, ui, tests]);
    expect(first.work.siblings[0].agent).toMatchObject({ agent_id: ids.b1, name: "API Agent", owner_name: "Bob" });
    expect(first.work.upstream).toEqual([]);
    expect(first.work.changesets).toEqual([]);

    // Dependents do not start early: nothing else is ready for anyone.
    const none = (await post(alice, `/agents/${ids.a2}/next-task`)).json().data;
    expect(none.task).toBeNull();
    // It says what it would take once its dependencies finish, and who is on them.
    expect(none.waiting_on).toEqual([
      expect.objectContaining({ task_id: ui, title: "Show discounts in the cart", waits_on: [expect.objectContaining({ task_id: apiTask, status: "ready" })] }),
    ]);
    const agentsNow = (await get(bob, "/agents")).json().data as Array<{ agent_id: string; status: string }>;
    expect(agentsNow.find((a) => a.agent_id === ids.a2)!.status).toBe("waiting");
    expect((await post(bob, `/agents/${ids.b1}/next-task`)).json().data.task).toBeNull();

    // Alice's agent finishes the types; its claimed files and summary flow downstream.
    await post(alice, "/claims", { agent_id: ids.a1, run_id: first.run.run_id, resource_type: "file", resource_key: "src/discounts/types.ts" });
    await post(alice, "/claims", { agent_id: ids.a1, run_id: first.run.run_id, resource_type: "file", resource_key: "src/discounts/index.ts" });
    await post(alice, `/agent-runs/${first.run.run_id}/finish`, { outcome: "completed", summary: "Added Discount = { kind: 'percent' | 'fixed'; value: number }." });

    // Bob's API agent (another member, another device) now gets its subtask with A's results.
    const second = (await post(bob, `/agents/${ids.b1}/next-task`)).json().data;
    expect(second.task.task_id).toBe(apiTask);
    expect(second.work.upstream).toEqual([
      {
        task_id: types,
        title: "Add the discount types",
        status: "done",
        completed_by: { agent_id: ids.a1, name: "Types Agent", owner_user_id: alice.userId, owner_name: "Alice" },
        run_id: first.run.run_id,
        summary: "Added Discount = { kind: 'percent' | 'fixed'; value: number }.",
        files: ["src/discounts/index.ts", "src/discounts/types.ts"],
        completed_at: expect.any(String),
        // Slice 7: the run shared no changeset.
        changeset: null,
      },
    ]);
    expect(second.work.changesets).toEqual([]);
    // Alice's second agent still waits (on the API, now in progress with Bob's agent).
    const still = (await post(alice, `/agents/${ids.a2}/next-task`)).json().data;
    expect(still.task).toBeNull();
    expect(still.waiting_on[0].waits_on[0]).toMatchObject({ task_id: apiTask, status: "in_progress", agent: { name: "API Agent", owner_name: "Bob" } });

    await post(bob, "/claims", { agent_id: ids.b1, run_id: second.run.run_id, resource_type: "file", resource_key: "src/discounts/api.ts" });
    await post(bob, `/agent-runs/${second.run.run_id}/finish`, { outcome: "completed", summary: "POST /orders/:id/discount returns the new total." });

    // The UI and the tests are ready now; each goes to the right agent.
    const third = (await post(alice, `/agents/${ids.a2}/next-task`)).json().data;
    expect(third.task.task_id).toBe(ui);
    expect((third.work.upstream as Array<{ task_id: string; completed_by: { name: string } }>).map((u) => [u.task_id, u.completed_by.name])).toEqual([[apiTask, "API Agent"]]);
    const fourth = (await post(bob, `/agents/${ids.b2}/next-task`)).json().data;
    expect(fourth.task.task_id).toBe(tests);
    await post(alice, `/agent-runs/${third.run.run_id}/finish`, { outcome: "completed" });
    await post(bob, `/agent-runs/${fourth.run.run_id}/finish`, { outcome: "completed" });
    const subtasks = (await get(bob, "/tasks?limit=100")).json().data as Array<{ task_id: string; status: string; parent_task_id: string | null }>;
    expect(subtasks.filter((t) => t.parent_task_id === work).every((t) => t.status === "done")).toBe(true);
  });

  it("refuses dependency cycles, forward references, waiting on the work item and tasks of another project", async () => {
    const work = await createTask(alice, "Refunds");
    const made = (await post(alice, `/tasks/${work}/subtasks`, { subtasks: [{ title: "Refund model" }, { title: "Refund endpoint", depends_on: [0] }] })).json().data;
    const [model, endpoint] = (made.subtasks as Array<{ task_id: string }>).map((t) => t.task_id);
    // A cycle through the existing dependency route.
    const cycle = await post(alice, "/dependencies", { source_task_id: model, target_task_id: endpoint });
    expect(cycle.statusCode).toBe(409);
    expect(cycle.json().error.details.reason).toBe("cycle");
    // A forward or self reference in one batch.
    for (const depends_on of [[0], [1]]) {
      const res = await post(alice, `/tasks/${work}/subtasks`, { subtasks: [{ title: "x", depends_on }] });
      expect(res.statusCode, JSON.stringify(depends_on)).toBe(400);
    }
    // The work item itself.
    expect((await post(alice, `/tasks/${work}/subtasks`, { subtasks: [{ title: "x", depends_on: [work] }] })).statusCode).toBe(400);
    // A task of another project (same organisation), as a dependency or as the parent.
    const elsewhere = await createTask(alice, "Elsewhere", {}, otherProjectId);
    const cross = await post(alice, `/tasks/${work}/subtasks`, { subtasks: [{ title: "x", depends_on: [elsewhere] }] });
    expect(cross.statusCode).toBe(400);
    expect(cross.json().error.details.task_ids).toEqual([elsewhere]);
    expect((await post(alice, `/tasks/${elsewhere}/subtasks`, { subtasks: [{ title: "x" }] })).statusCode).toBe(404);
    // The cross-project dependency route refuses too.
    expect((await post(alice, "/dependencies", { source_task_id: model, target_task_id: elsewhere })).statusCode).toBe(400);
    // Size caps.
    expect((await post(alice, `/tasks/${work}/subtasks`, { subtasks: Array.from({ length: 11 }, (_, i) => ({ title: `t${i}` })) })).statusCode).toBe(400);
    expect((await post(alice, `/tasks/${work}/subtasks`, { subtasks: [{ title: "x".repeat(301) }] })).statusCode).toBe(400);
    expect((await post(alice, `/tasks/${work}/subtasks`, { subtasks: [] })).statusCode).toBe(400);
    // Nothing above was half-written.
    const all = (await get(alice, "/tasks?limit=200")).json().data as Array<{ parent_task_id: string | null }>;
    expect(all.filter((t) => t.parent_task_id === work)).toHaveLength(2);
  });

  it("an agent plans subtasks only for the task it is running, as its owner, within limits", async () => {
    await finishAll();
    const work = await createTask(alice, "Discount codes", { status: "ready" });
    const started = (await post(bob, "/agent-runs", { agent_id: ids.b1, task_id: work })).json().data;
    // Bob's agent proposes subtasks of its own task: recorded as the agent's.
    const res = await post(bob, `/tasks/${work}/subtasks`, { agent_id: ids.b1, subtasks: [{ title: "Code generator" }, { title: "Redeem endpoint", depends_on: [0] }] });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().data.subtasks[0].created_by).toEqual({ type: "agent", id: ids.b1 });
    const evts = await events();
    const created = evts.filter((e) => e.type === "task.created" && e.payload["parent_task_id"] === work);
    expect(created).toHaveLength(2);

    // Not someone else's agent, not a task it is not on, no assignments.
    expect((await post(alice, `/tasks/${work}/subtasks`, { agent_id: ids.b1, subtasks: [{ title: "x" }] })).statusCode).toBe(403);
    const other = await createTask(alice, "Unrelated");
    const notOn = await post(bob, `/tasks/${other}/subtasks`, { agent_id: ids.b1, subtasks: [{ title: "x" }] });
    expect(notOn.statusCode).toBe(409);
    expect(notOn.json().error.details.reason).toBe("not_on_task");
    expect((await post(bob, `/tasks/${work}/subtasks`, { agent_id: ids.b1, subtasks: [{ title: "x", assignee_agent_id: ids.a1 }] })).statusCode).toBe(400);
    // Per-run budget (30): two more full batches fit, the next does not.
    for (let i = 0; i < 2; i++) {
      const batch = await post(bob, `/tasks/${work}/subtasks`, { agent_id: ids.b1, subtasks: Array.from({ length: 10 }, (_, j) => ({ title: `b${i}-${j}` })) });
      expect(batch.statusCode).toBe(201);
    }
    const over = await post(bob, `/tasks/${work}/subtasks`, { agent_id: ids.b1, subtasks: Array.from({ length: 9 }, (_, j) => ({ title: `over-${j}` })) });
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe("RATE_LIMITED");
    await post(bob, `/agent-runs/${started.run.run_id}/finish`, { outcome: "cancelled" });
  });

  it("viewers cannot add subtasks; other organisations cannot see or touch the work", async () => {
    const work = await createTask(alice, "Viewer check");
    const viewer = await post(vera, `/tasks/${work}/subtasks`, { subtasks: [{ title: "x" }] });
    expect(viewer.statusCode).toBe(403);
    expect((await get(vera, "/tasks?limit=5")).statusCode).toBe(200);
    expect((await post(eve, `/tasks/${work}/subtasks`, { subtasks: [{ title: "x" }] })).statusCode).toBe(404);
    expect((await post(eve, "/messages", { work_task_id: work, body: "hello" })).statusCode).toBe(404);
    expect((await get(eve, "/messages")).statusCode).toBe(404);
  });
});

describe("messages between agents", () => {
  it("an agent writes to another member's agent; the recipient's device receives it once; the team sees the thread", async () => {
    await finishAll();
    await clearQueue();
    const work = await createTask(alice, "Loyalty points", { status: "backlog" });
    const made = (await post(alice, `/tasks/${work}/subtasks`, { subtasks: [{ title: "Points API" }, { title: "Points UI" }] })).json().data;
    const [pointsApi, pointsUi] = (made.subtasks as Array<{ task_id: string }>).map((t) => t.task_id);
    const bobRun = (await post(bob, "/agent-runs", { agent_id: ids.b1, task_id: pointsApi })).json().data.run.run_id as string;
    const aliceRun = (await post(alice, "/agent-runs", { agent_id: ids.a2, task_id: pointsUi })).json().data.run.run_id as string;

    // Direct, from Bob's agent to Alice's agent.
    const direct = await post(bob, "/messages", {
      from_agent_id: ids.b1,
      to_agent_id: ids.a2,
      message_type: "dependency_notice",
      body: "GET /points returns { balance: number }.",
    });
    expect(direct.statusCode, direct.body).toBe(201);
    expect(direct.json().data).toMatchObject({
      from: { type: "agent", agent_id: ids.b1, agent_name: "API Agent", user_id: bob.userId, user_name: "Bob" },
      to_agent: { agent_id: ids.a2, name: "UI Agent", owner_user_id: alice.userId, owner_name: "Alice" },
      work_task_id: work,
      task_id: pointsApi,
      run_id: bobRun,
      message_type: "dependency_notice",
    });
    // To everyone on the work item, from a person (Alice).
    const toWork = await post(alice, "/messages", { work_task_id: work, body: "Use the shared money formatter." });
    expect(toWork.statusCode).toBe(201);
    expect(toWork.json().data.from).toMatchObject({ type: "human", agent_id: null, user_name: "Alice" });

    // Alice's device takes them into her agent's next turn; the direct one only once.
    const got = (await post(alice, `/agents/${ids.a2}/messages/receive`, {})).json().data;
    expect(got.work_task_id).toBe(work);
    expect((got.messages as Array<{ body: string }>).map((m) => m.body)).toEqual(["GET /points returns { balance: number }.", "Use the shared money formatter."]);
    const again = (await post(alice, `/agents/${ids.a2}/messages/receive`, { after: got.cursor })).json().data;
    expect(again.messages).toEqual([]);
    // Bob's agent receives the note to the work item, never its own messages.
    const bobGot = (await post(bob, `/agents/${ids.b1}/messages/receive`, {})).json().data;
    expect((bobGot.messages as Array<{ body: string }>).map((m) => m.body)).toEqual(["Use the shared money formatter."]);
    // Only the owner's device can receive an agent's messages.
    expect((await post(bob, `/agents/${ids.a2}/messages/receive`, {})).statusCode).toBe(403);

    // Every member sees the thread, including the viewer, and it is an event for live views.
    const thread = (await get(vera, `/messages?work_task_id=${work}`)).json().data as Array<{ body: string; delivered_at: string | null }>;
    expect(thread.map((m) => m.body)).toEqual(["Use the shared money formatter.", "GET /points returns { balance: number }."]);
    expect(thread[1]!.delivered_at).not.toBeNull();
    expect((await events()).filter((e) => e.type === "agent.message")).toHaveLength(2);

    await post(bob, `/agent-runs/${bobRun}/finish`, { outcome: "completed" });
    await post(alice, `/agent-runs/${aliceRun}/finish`, { outcome: "completed" });
  });

  it("only owners speak for an agent; agents need a live run; viewers cannot write; sizes are capped", async () => {
    await finishAll();
    const work = await createTask(alice, "Ownership check", { status: "backlog" });
    // Alice cannot send as Bob's agent.
    expect((await post(alice, "/messages", { from_agent_id: ids.b1, work_task_id: work, body: "I am Bob's agent" })).statusCode).toBe(403);
    // An agent without a running task cannot speak.
    const idle = await post(bob, "/messages", { from_agent_id: ids.b1, work_task_id: work, body: "hi" });
    expect(idle.statusCode).toBe(409);
    expect(idle.json().error.details.reason).toBe("run_not_active");
    // A viewer cannot write; nobody can write to an agent of another project or into thin air.
    expect((await post(vera, "/messages", { work_task_id: work, body: "hello" })).statusCode).toBe(403);
    expect((await post(alice, "/messages", { body: "to nobody" })).statusCode).toBe(400);
    const otherWork = await createTask(alice, "Other project work", {}, otherProjectId);
    expect((await post(alice, "/messages", { work_task_id: otherWork, body: "x" })).statusCode).toBe(400);
    // Size limits and unknown fields.
    expect((await post(alice, "/messages", { work_task_id: work, body: "x".repeat(2001) })).statusCode).toBe(400);
    expect((await post(alice, "/messages", { work_task_id: work, body: "   " })).statusCode).toBe(400);
    expect((await post(alice, "/messages", { work_task_id: work, body: "x", from_user_id: bob.userId })).statusCode).toBe(400);
  });

  it("rate limits: per sender per minute, and per agent run", async () => {
    await finishAll();
    const work = await createTask(alice, "Chatty", { status: "backlog" });
    const t = (await post(alice, `/tasks/${work}/subtasks`, { subtasks: [{ title: "Chatty part" }] })).json().data.subtasks[0].task_id as string;
    const run = (await post(bob, "/agent-runs", { agent_id: ids.b2, task_id: t })).json().data.run.run_id as string;
    const send = () => post(bob, "/messages", { from_agent_id: ids.b2, to_agent_id: ids.a1, body: "ping" });
    for (let i = 0; i < MAX_MESSAGES_PER_MINUTE; i++) expect((await send()).statusCode).toBe(201);
    const limited = await send();
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe("RATE_LIMITED");

    // Per run: pretend the minute passed; the run's total still stops at the cap.
    const owner = createDb(TEST_OWNER_URL, { max: 1 });
    try {
      await owner.db.update(agentMessages).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(agentMessages.runId, run));
      for (let i = MAX_MESSAGES_PER_MINUTE; i < MAX_AGENT_MESSAGES_PER_RUN; i++) expect((await send()).statusCode).toBe(201);
      await owner.db.update(agentMessages).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(agentMessages.runId, run));
    } finally {
      await owner.close();
    }
    const perRun = await send();
    expect(perRun.statusCode).toBe(429);
    expect(perRun.json().error.details.limit).toBe(MAX_AGENT_MESSAGES_PER_RUN);
    await post(bob, `/agent-runs/${run}/finish`, { outcome: "completed" });
  });

  it("row-level security keeps messages inside the organisation", async () => {
    const mine = await withTenantTx(h.db.db, { orgIds: [alice.orgId], userId: alice.userId }, (tx) => tx.select({ id: agentMessages.id }).from(agentMessages));
    expect(mine.length).toBeGreaterThan(0);
    const theirs = await withTenantTx(h.db.db, { orgIds: [eve.orgId], userId: eve.userId }, (tx) => tx.select({ id: agentMessages.id }).from(agentMessages));
    expect(theirs).toEqual([]);
    // Writing a row into another organisation is refused by the policy itself.
    const [one] = mine;
    await expect(
      withTenantTx(h.db.db, { orgIds: [eve.orgId], userId: eve.userId }, (tx) =>
        tx.insert(agentMessages).values({
          id: `msg_${"0".repeat(25)}1`,
          organizationId: alice.orgId,
          projectId,
          fromType: "human",
          fromUserId: eve.userId,
          workTaskId: null,
          toAgentId: ids.a1,
          body: "smuggled",
        }),
      ),
    ).rejects.toThrow();
    expect(one).toBeDefined();
  });
});
