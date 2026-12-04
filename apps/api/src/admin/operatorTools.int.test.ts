import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentRuns, auditLogs, claims, createDb, projectEvents, tasks, userIdentities, type DbHandle } from "@conflux/db";
import { TEST_OWNER_URL } from "@conflux/db/testing";
import { createHarness, idemKey, type Harness, type TestUser } from "../testing/harness";
import { forceHandoff, linkIdentity, OperatorError, type OperatorContext } from "./operatorTools";

/** Operator tools (launch-checklist.md C9): identity linking and forced run handoff. */
const WORKER_URL =
  process.env["CONFLUX_TEST_WORKER_DATABASE_URL"] ?? "postgres://conflux_worker:conflux_worker_dev@127.0.0.1:5432/conflux_test";

let h: Harness;
let worker: DbHandle;
let owner: DbHandle;
let alice: TestUser;
let bob: TestUser;

const dry: OperatorContext = { operator: "ops@example.test", reason: "WorkOS switch, ticket 42", apply: false };
const apply: OperatorContext = { ...dry, apply: true };
const ISSUER = "https://auth.example.test/";

const audits = (resourceId: string) => owner.db.select().from(auditLogs).where(eq(auditLogs.resourceId, resourceId));

beforeAll(async () => {
  h = await createHarness();
  worker = createDb(WORKER_URL, { max: 1 });
  owner = createDb(TEST_OWNER_URL, { max: 1 });
  alice = await h.signUp("Alice");
  bob = await h.signUp("Bob");
});

afterAll(async () => {
  await worker?.close();
  await owner?.close();
  await h?.close();
});

describe("link-identity", () => {
  it("dry-runs by default, then links with an audit record; sign-in opens the existing account", async () => {
    const input = { user: alice.userId, issuer: ISSUER, subject: "workos|alice" };
    const plan = await linkIdentity(h.db.db, input, dry);
    expect(plan).toMatchObject({ applied: false, action: "linked", userId: alice.userId });
    expect(await owner.db.select().from(userIdentities).where(eq(userIdentities.subject, "workos|alice"))).toEqual([]);
    expect(await audits(plan.identityId)).toEqual([]);

    const done = await linkIdentity(h.db.db, input, apply);
    expect(done).toMatchObject({ applied: true, action: "linked", userId: alice.userId });
    const [row] = await audits(done.identityId);
    expect(row).toMatchObject({ actorType: "system", actorId: "operator:ops@example.test", action: "admin.identity.link", status: "success" });
    expect(row!.metadata).toMatchObject({ user_id: alice.userId, reason: "WorkOS switch, ticket 42" });

    const session = await h.sessions.signIn(
      { issuer: ISSUER, subject: "workos|alice", email: "alice-new@test.local", emailVerified: true, name: "Alice" },
      { deviceId: "device-linked" },
    );
    expect(session.user.id).toBe(alice.userId);

    // Linking again is a no-op.
    expect(await linkIdentity(h.db.db, input, apply)).toMatchObject({ action: "unchanged" });
  });

  it("moves an identity from another user only with --relink", async () => {
    const input = { user: bob.userId, issuer: ISSUER, subject: "workos|alice" };
    await expect(linkIdentity(h.db.db, input, apply)).rejects.toThrow(/--relink/);
    const moved = await linkIdentity(h.db.db, { ...input, relink: true }, apply);
    expect(moved).toMatchObject({ action: "relinked", previousUserId: alice.userId, userId: bob.userId });
    expect((await audits(moved.identityId)).map((a) => a.action)).toContain("admin.identity.relink");
  });

  it("validates its input", async () => {
    const base = { user: alice.userId, issuer: ISSUER, subject: "s" };
    await expect(linkIdentity(h.db.db, { ...base, issuer: "not a url" }, apply)).rejects.toBeInstanceOf(OperatorError);
    await expect(linkIdentity(h.db.db, { ...base, issuer: "http://evil.example/" }, apply)).rejects.toBeInstanceOf(OperatorError);
    await expect(linkIdentity(h.db.db, { ...base, subject: "" }, apply)).rejects.toBeInstanceOf(OperatorError);
    await expect(linkIdentity(h.db.db, { ...base, user: "usr_nobody" }, apply)).rejects.toThrow(/No user/);
    await expect(linkIdentity(h.db.db, base, { ...apply, operator: "x" })).rejects.toThrow(/--operator/);
    await expect(linkIdentity(h.db.db, base, { ...apply, reason: "" })).rejects.toThrow(/--reason/);
  });
});

describe("force-handoff", () => {
  async function runningRun() {
    const created = await h.app.inject({ method: "POST", url: "/api/v1/projects", headers: { ...alice.headers, "idempotency-key": idemKey() }, payload: { name: "Stuck" } });
    const projectId = created.json().data.project_id as string;
    const post = (suffix: string, payload: Record<string, unknown>) =>
      h.app.inject({ method: "POST", url: `/api/v1/projects/${projectId}${suffix}`, headers: alice.headers, payload });
    const reg = await post("/agents", { client_agent_id: "stuck", device_id: "stuck-device", name: "Agent stuck", role: "backend" });
    const agentId = reg.json().data.agent_id as string;
    const run = await post("/agent-runs", { agent_id: agentId, title: "Stuck work" });
    expect(run.statusCode, run.body).toBe(201);
    const runId = run.json().data.run.run_id as string;
    const claim = await post("/claims", { agent_id: agentId, run_id: runId, resource_type: "file", resource_key: "src/a.ts" });
    expect(claim.statusCode, claim.body).toBe(201);
    return { projectId, agentId, runId, taskId: run.json().data.task.task_id as string };
  }

  it("dry-runs, then hands the run off like the app does, with an event and an audit record", async () => {
    const r = await runningRun();
    const plan = await forceHandoff(worker.db, h.db.db, { runId: r.runId }, dry);
    expect(plan).toMatchObject({ applied: false, runId: r.runId, projectId: r.projectId, previousStatus: "running" });
    expect((await owner.db.select().from(agentRuns).where(eq(agentRuns.id, r.runId)))[0]!.status).toBe("running");

    const done = await forceHandoff(worker.db, h.db.db, { runId: r.runId, note: "Device is gone; pick this up." }, apply);
    expect(done).toMatchObject({ applied: true, status: "handed_off" });
    const [run] = await owner.db.select().from(agentRuns).where(eq(agentRuns.id, r.runId));
    expect(run).toMatchObject({ status: "handed_off", handoffNote: "Device is gone; pick this up." });
    const [task] = await owner.db.select().from(tasks).where(eq(tasks.id, r.taskId));
    expect(task).toMatchObject({ status: "ready", assignedActorId: null });
    const active = await owner.db.select().from(claims).where(and(eq(claims.runId, r.runId), eq(claims.status, "active")));
    expect(active).toEqual([]);
    const events = await owner.db.select().from(projectEvents).where(and(eq(projectEvents.projectId, r.projectId), eq(projectEvents.eventType, "task.handoff")));
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({ run_id: r.runId, run_status: "handed_off" });
    const [row] = await audits(r.runId);
    expect(row).toMatchObject({ action: "admin.run.handoff", actorId: "operator:ops@example.test", organizationId: alice.orgId });

    // A finished run is refused (the worker only sees running runs).
    await expect(forceHandoff(worker.db, h.db.db, { runId: r.runId }, apply)).rejects.toThrow(/No running run/);
  });

  it("validates the run id", async () => {
    await expect(forceHandoff(worker.db, h.db.db, { runId: "x; DROP TABLE agent_runs" }, apply)).rejects.toThrow(/--run/);
  });
});
