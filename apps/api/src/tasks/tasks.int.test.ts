import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, newId, projectEvents, tasks } from "@conflux/db";
import { TEST_OWNER_URL } from "@conflux/db/testing";
import { createHarness, idemKey, type Harness, type TestUser } from "../testing/harness";
import { TASK_STATUSES, TASK_TRANSITIONS, canTransition } from "./taskRoutes";

let h: Harness;
let alice: TestUser;
let bob: TestUser;
let eve: TestUser;
let projectId: string;

beforeAll(async () => {
  h = await createHarness();
  alice = await h.signUp("Alice");
  bob = await h.signUp("Bob");
  eve = await h.signUp("Eve");
  projectId = (
    await h.app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers: { ...alice.headers, "idempotency-key": idemKey() },
      payload: { name: "Tasks" },
    })
  ).json().data.project_id;
  await h.addMember(alice, projectId, bob, "developer");
});

afterAll(async () => {
  await h?.close();
});

const url = (suffix = "") => `/api/v1/projects/${projectId}/tasks${suffix}`;

async function create(user: TestUser, payload: Record<string, unknown>, key = idemKey()) {
  return h.app.inject({ method: "POST", url: url(), headers: { ...user.headers, "idempotency-key": key }, payload });
}

async function eventTypes(): Promise<string[]> {
  const owner = createDb(TEST_OWNER_URL, { max: 1 });
  try {
    const rows = await owner.db.select({ t: projectEvents.eventType }).from(projectEvents).where(eq(projectEvents.projectId, projectId)).orderBy(asc(projectEvents.sequence));
    return rows.map((r) => r.t);
  } finally {
    await owner.close();
  }
}

describe("transition table (TASK-API-TASK-004)", () => {
  it("covers every status and only names known statuses", () => {
    for (const s of TASK_STATUSES) for (const to of TASK_TRANSITIONS[s]) expect(TASK_STATUSES).toContain(to);
    expect(canTransition("done", "cancelled")).toBe(false);
    expect(canTransition("cancelled", "backlog")).toBe(true);
  });
});

describe("create (TASK-API-TASK-001)", () => {
  it("creates a task with an event, honouring client ids and idempotency", async () => {
    const taskId = newId("task");
    const key = idemKey();
    const res = await create(bob, { task_id: taskId, title: "Add order validation", priority: "high" }, key);
    expect(res.statusCode).toBe(201);
    expect(res.json().data).toMatchObject({ task_id: taskId, status: "backlog", priority: "high", created_by: { type: "human", id: bob.userId }, version: 1 });
    const retry = await create(bob, { task_id: taskId, title: "Add order validation", priority: "high" }, key);
    expect(retry.json().data.task_id).toBe(taskId);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    // Same client id with a new key is a real conflict, not a duplicate.
    expect((await create(bob, { task_id: taskId, title: "Other" })).statusCode).toBe(409);
    expect((await eventTypes()).filter((t) => t === "task.created")).toHaveLength(1);
  });

  it("requires developer+, membership, and a project-local parent", async () => {
    // Eve is not a member at all.
    expect((await create(eve, { title: "nope" })).statusCode).toBe(404);
    const foreign = await create(alice, { title: "child", parent_task_id: newId("task") });
    expect(foreign.statusCode).toBe(400);
    const badAssignee = await create(alice, { title: "x", assignee: { type: "human", id: eve.userId } });
    expect(badAssignee.statusCode).toBe(400);
  });
});

describe("update, assign and transitions (TASK-API-TASK-002/003/004)", () => {
  let taskId: string;
  beforeAll(async () => {
    taskId = (await create(alice, { title: "Ship checkout", status: "ready" })).json().data.task_id;
  });
  const patch = (user: TestUser, payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
    h.app.inject({ method: "PATCH", url: url(`/${taskId}`), headers: { ...user.headers, ...headers }, payload });

  it("edits fields with optimistic concurrency", async () => {
    const stale = await patch(bob, { title: "Ship checkout v2" }, { "if-match": '"9"' });
    expect(stale.json().error.code).toBe("RESOURCE_VERSION_CONFLICT");
    const res = await patch(bob, { title: "Ship checkout v2", priority: "urgent" }, { "if-match": '"1"' });
    expect(res.json().data).toMatchObject({ title: "Ship checkout v2", priority: "urgent", version: 2 });
    expect(res.headers["etag"]).toBe('"2"');
  });

  it("assigns to project members (or agents) as a reassignment event", async () => {
    const res = await patch(alice, { assignee: { type: "human", id: bob.userId } });
    expect(res.json().data.assignee).toEqual({ type: "human", id: bob.userId });
    await patch(alice, { assignee: { type: "agent", id: "agent_backend_01" } });
    expect((await eventTypes()).filter((t) => t === "task.reassigned")).toHaveLength(2);
    expect((await patch(alice, { assignee: { type: "human", id: eve.userId } })).statusCode).toBe(400);
  });

  it("enforces the transition table and blocked reasons", async () => {
    expect((await patch(bob, { status: "blocked" })).json().error.details).toMatchObject({ field: "blocked_reason" });
    const blocked = await patch(bob, { status: "blocked", blocked_reason: "Waiting on payments API" });
    expect(blocked.json().data).toMatchObject({ status: "blocked", blocked_reason: "Waiting on payments API" });
    const illegal = await patch(bob, { status: "done" });
    expect(illegal.statusCode).toBe(409);
    expect(illegal.json().error.details).toMatchObject({ from: "blocked", to: "done" });
    const unblocked = await patch(bob, { status: "in_progress" });
    expect(unblocked.json().data).toMatchObject({ status: "in_progress", blocked_reason: null });
  });

  it("completes and reopens with completed_at bookkeeping", async () => {
    const done = await h.app.inject({ method: "POST", url: url(`/${taskId}/complete`), headers: bob.headers });
    expect(done.json().data.status).toBe("done");
    expect(done.json().data.completed_at).not.toBeNull();
    const reopened = await patch(bob, { status: "in_progress" });
    expect(reopened.json().data.completed_at).toBeNull();
  });
});

describe("claim and block actions", () => {
  it("claims an open task, refuses to steal one in progress", async () => {
    const taskId = (await create(alice, { title: "Claimable", status: "ready" })).json().data.task_id;
    const claim = await h.app.inject({ method: "POST", url: url(`/${taskId}/claim`), headers: bob.headers });
    expect(claim.json().data).toMatchObject({ status: "in_progress", assignee: { type: "human", id: bob.userId } });
    const steal = await h.app.inject({ method: "POST", url: url(`/${taskId}/claim`), headers: alice.headers });
    expect(steal.statusCode).toBe(409);
    expect(steal.json().error.details.assignee).toEqual({ type: "human", id: bob.userId });

    const block = await h.app.inject({ method: "POST", url: url(`/${taskId}/block`), headers: bob.headers, payload: { reason: "Need schema review" } });
    expect(block.json().data).toMatchObject({ status: "blocked", blocked_reason: "Need schema review" });
  });

  it("serialises concurrent claims: exactly one wins", async () => {
    const taskId = (await create(alice, { title: "Race", status: "ready" })).json().data.task_id;
    const [a, b] = await Promise.all([
      h.app.inject({ method: "POST", url: url(`/${taskId}/claim`), headers: alice.headers }),
      h.app.inject({ method: "POST", url: url(`/${taskId}/claim`), headers: bob.headers }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
  });
});

describe("list and activity (TASK-API-TASK-005)", () => {
  it("filters tasks by status and paginates", async () => {
    const res = await h.app.inject({ method: "GET", url: url("?status=blocked&limit=1"), headers: alice.headers });
    expect(res.json().data).toHaveLength(1);
    expect(res.json().data[0].status).toBe("blocked");
    expect(res.json().next_cursor === null || typeof res.json().next_cursor === "string").toBe(true);
  });

  it("returns task activity newest first with filters", async () => {
    const taskId = (await create(alice, { title: "Tracked" })).json().data.task_id;
    await h.app.inject({ method: "PATCH", url: url(`/${taskId}`), headers: alice.headers, payload: { status: "ready" } });
    await h.app.inject({ method: "POST", url: url(`/${taskId}/claim`), headers: bob.headers });
    const res = await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}/activity?task_id=${taskId}`, headers: alice.headers });
    const items = res.json().data as Array<{ type: string; actor: { id: string }; summary: string }>;
    expect(items.map((i) => i.type)).toEqual(["task.claimed", "task.updated", "task.created"]);
    expect(items[0]!.actor.id).toBe(bob.userId);

    const byActor = await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}/activity?task_id=${taskId}&actor_id=${bob.userId}`, headers: alice.headers });
    expect(byActor.json().data).toHaveLength(1);
    expect((await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}/activity`, headers: eve.headers })).statusCode).toBe(404);
  });

  it("keeps the project's task summary in sync", async () => {
    const res = await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}`, headers: alice.headers });
    const summary = res.json().data.task_summary as { total: number; by_status: Record<string, number> };
    const owner = createDb(TEST_OWNER_URL, { max: 1 });
    const count = (await owner.db.select().from(tasks).where(eq(tasks.projectId, projectId))).length;
    await owner.close();
    expect(summary.total).toBe(count);
  });
});
