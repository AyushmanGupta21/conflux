import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHarness, idemKey, type Harness, type TestUser } from "../testing/harness";

/**
 * The combined Team view (`GET /projects/:id/team/view`): one request and one tenant
 * transaction instead of ~9 list calls per refresh. Its lists must equal what the
 * individual routes return, with the same filters, ordering, limits and access rules.
 */
let h: Harness;
let alice: TestUser; // owner
let bob: TestUser; // developer
let vera: TestUser; // member (lowest role: reads everything here)
let eve: TestUser; // another organisation
let projectId: string;
const ids = { a1: "", b1: "", b2: "" };

const api = (suffix: string, project = projectId) => `/api/v1/projects/${project}${suffix}`;

async function post(user: TestUser, suffix: string, payload?: Record<string, unknown>) {
  return h.app.inject({ method: "POST", url: api(suffix), headers: user.headers, ...(payload ? { payload } : {}) });
}
async function get(user: TestUser, suffix: string, project = projectId) {
  return h.app.inject({ method: "GET", url: api(suffix, project), headers: user.headers });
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
async function start(user: TestUser, agent: string, task: { title: string } | { task_id: string }) {
  const res = await post(user, "/agent-runs", { agent_id: agent, ...task });
  expect(res.statusCode, res.body).toBe(201);
  const data = res.json().data;
  return { runId: data.run.run_id as string, taskId: data.task.task_id as string };
}
async function claim(user: TestUser, agent: string, runId: string, path: string) {
  const res = await post(user, "/claims", { agent_id: agent, run_id: runId, resource_type: "file", resource_key: path });
  expect([200, 201], res.body).toContain(res.statusCode);
}

/** The individual list calls the Team view used to make, with its query strings. */
async function individually(user: TestUser) {
  const data = async (suffix: string) => {
    const res = await get(user, suffix);
    expect(res.statusCode, `${suffix}: ${res.body}`).toBe(200);
    return res.json().data as unknown[];
  };
  return {
    agents: await data("/agents"),
    running_runs: await data("/agent-runs?status=running&limit=200"),
    claims: await data("/claims"),
    dependencies: await data("/dependencies"),
    ready_tasks: await data("/tasks?status=ready&limit=50"),
    recent_runs: await data("/agent-runs?limit=50"),
    tasks: await data("/tasks?limit=200"),
    messages: await data("/messages?limit=100"),
    changesets: await data("/changesets?limit=100"),
  };
}

const STATUS_KEYS = ["agents", "running_runs", "claims", "dependencies", "ready_tasks"];
const VIEW_KEYS = ["recent_runs", "tasks", "messages", "changesets"];

beforeAll(async () => {
  h = await createHarness();
  alice = await h.signUp("Alice");
  bob = await h.signUp("Bob");
  vera = await h.signUp("Vera");
  eve = await h.signUp("Eve");
  projectId = (
    await h.app.inject({ method: "POST", url: "/api/v1/projects", headers: { ...alice.headers, "idempotency-key": idemKey() }, payload: { name: "Team" } })
  ).json().data.project_id as string;
  await h.addMember(alice, projectId, bob, "developer");
  await h.addMember(alice, projectId, vera, "member");
  ids.a1 = await register(alice, "alice-laptop", "agent-1", "UI Agent");
  ids.b1 = await register(bob, "bob-desktop", "agent-1", "API Agent");
  ids.b2 = await register(bob, "bob-desktop", "agent-2", "Test Agent");

  // A finished run that left a changeset, a running run holding a claim, ready and backlog
  // tasks, a dependency and a message: every list in the view has something in it.
  const done = await start(bob, ids.b1, { title: "Checkout API" });
  await claim(bob, ids.b1, done.runId, "src/checkout/api.ts");
  const upload = await post(bob, `/agent-runs/${done.runId}/changeset`, {
    kind: "complete",
    files: [{ path: "src/checkout/api.ts", op: "create", after_text: "export const api = 1;\n" }],
  });
  expect(upload.statusCode, upload.body).toBe(201);
  const finished = await post(bob, `/agent-runs/${done.runId}/finish`, { outcome: "completed", summary: "API done" });
  expect(finished.statusCode, finished.body).toBe(200);

  const ui = await start(alice, ids.a1, { title: "Checkout UI" });
  await claim(alice, ids.a1, ui.runId, "src/checkout/Page.tsx");

  const ready1 = await createTask(alice, "Write tests", { status: "ready" });
  await createTask(alice, "Docs", { status: "ready" });
  await createTask(alice, "Later", { status: "backlog" });
  const dep = await post(alice, "/dependencies", { source_task_id: ready1, target_task_id: ui.taskId });
  expect([200, 201], dep.body).toContain(dep.statusCode);
  const msg = await post(alice, "/messages", { work_task_id: ui.taskId, body: "Use the shared money formatter." });
  expect([200, 201], msg.body).toContain(msg.statusCode);
});

afterAll(async () => {
  vi.restoreAllMocks();
  await h?.close();
});

describe("GET /team/view", () => {
  it("returns exactly what the individual list routes return (default scope = view)", async () => {
    const res = await get(vera, "/team/view");
    expect(res.statusCode, res.body).toBe(200);
    const view = res.json().data as Record<string, unknown[]>;
    expect(Object.keys(view).sort()).toEqual([...STATUS_KEYS, ...VIEW_KEYS].sort());

    const expected = await individually(vera);
    expect(view).toEqual(expected);

    // The seed reached every list (equality of empty lists would prove little).
    for (const key of [...STATUS_KEYS, ...VIEW_KEYS]) expect(view[key]!.length, key).toBeGreaterThan(0);
    expect(view["running_runs"]).toHaveLength(1);
    expect(view["recent_runs"]).toHaveLength(2);
    expect(view["ready_tasks"]).toHaveLength(2);
    expect(view["tasks"]).toHaveLength(5);
    // Same order as the routes: newest tasks first, claims by path.
    expect((view["ready_tasks"] as Array<{ title: string }>).map((t) => t.title)).toEqual(["Docs", "Write tests"]);
    // Metadata only: changeset texts never come with the list.
    expect(JSON.stringify(view["changesets"])).not.toContain("export const api");
  });

  it("scope=status returns only the status lists (the view keys are absent, not empty)", async () => {
    const res = await get(bob, "/team/view?scope=status");
    expect(res.statusCode, res.body).toBe(200);
    const status = res.json().data as Record<string, unknown>;
    expect(Object.keys(status).sort()).toEqual([...STATUS_KEYS].sort());
    for (const key of VIEW_KEYS) expect(key in status).toBe(false);
    const expected = await individually(bob);
    expect(status).toEqual(Object.fromEntries(STATUS_KEYS.map((k) => [k, expected[k as keyof typeof expected]])));

    expect((await get(bob, "/team/view?scope=view")).json().data).toEqual(expected);
  });

  it("rejects an unknown scope", async () => {
    expect((await get(bob, "/team/view?scope=everything")).statusCode).toBe(400);
  });

  it("is not found for another organisation and for a missing project; needs sign-in", async () => {
    const other = await get(eve, "/team/view");
    expect(other.statusCode).toBe(404);
    expect(other.body).not.toContain("Checkout");
    expect((await get(eve, "/team/view?scope=status")).statusCode).toBe(404);
    expect((await get(alice, "/team/view", "proj_00000000000000000000000000")).statusCode).toBe(404);
    expect((await h.app.inject({ method: "GET", url: api("/team/view") })).statusCode).toBe(401);
  });

  it("uses one tenant transaction, like a single list call", async () => {
    // Baseline: authentication + tenant resolution + one list route's transaction.
    const spy = vi.spyOn(h.db.db, "transaction");
    expect((await get(vera, "/agents")).statusCode).toBe(200);
    const single = spy.mock.calls.length;
    spy.mockClear();

    expect((await get(vera, "/team/view")).statusCode).toBe(200);
    const combined = spy.mock.calls.length;
    spy.mockClear();
    expect((await get(vera, "/team/view?scope=status")).statusCode).toBe(200);
    const status = spy.mock.calls.length;
    spy.mockRestore();

    expect(single).toBeGreaterThan(0);
    expect(combined).toBe(single);
    expect(status).toBe(single);
  });
});
