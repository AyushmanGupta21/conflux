import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentRuns, agents, createDb, projectEvents, type DbHandle } from "@conflux/db";
import { TEST_OWNER_URL } from "@conflux/db/testing";
import { createHarness, idemKey, type Harness, type TestUser } from "../testing/harness";
import { StaleRunSweeper } from "./staleRunSweeper";

/**
 * Background handoff of runs whose agent stopped heart-beating (no other agent needs to ask
 * for work first). Discovery on the worker role (migration 0011), handoff on the app role in
 * the run's own tenant, through the same code and events as next-task.
 */
const WORKER_URL =
  process.env["CONFLUX_TEST_WORKER_DATABASE_URL"] ?? "postgres://conflux_worker:conflux_worker_dev@127.0.0.1:5432/conflux_test";

let h: Harness;
let worker: DbHandle;
let owner: DbHandle;
let alice: TestUser;
let eve: TestUser;

async function project(user: TestUser, name: string): Promise<string> {
  const res = await h.app.inject({ method: "POST", url: "/api/v1/projects", headers: { ...user.headers, "idempotency-key": idemKey() }, payload: { name } });
  return res.json().data.project_id as string;
}

async function runningAgent(user: TestUser, projectId: string, local: string): Promise<{ agentId: string; runId: string; taskId: string }> {
  const post = (suffix: string, payload: Record<string, unknown>) =>
    h.app.inject({ method: "POST", url: `/api/v1/projects/${projectId}${suffix}`, headers: user.headers, payload });
  const reg = await post("/agents", { client_agent_id: local, device_id: "stale-device", name: `Agent ${local}`, role: "backend" });
  expect([200, 201], reg.body).toContain(reg.statusCode);
  const agentId = reg.json().data.agent_id as string;
  const run = await post("/agent-runs", { agent_id: agentId, title: `Work for ${local}` });
  expect(run.statusCode, run.body).toBe(201);
  return { agentId, runId: run.json().data.run.run_id as string, taskId: run.json().data.task.task_id as string };
}

const silence = (agentId: string, seconds: number) =>
  owner.db.update(agents).set({ lastHeartbeatAt: sql`now() - make_interval(secs => ${seconds})` }).where(eq(agents.id, agentId));
const runStatus = async (runId: string) => (await owner.db.select({ s: agentRuns.status }).from(agentRuns).where(eq(agentRuns.id, runId)))[0]?.s;

beforeAll(async () => {
  h = await createHarness();
  worker = createDb(WORKER_URL, { max: 2 });
  owner = createDb(TEST_OWNER_URL, { max: 2 });
  alice = await h.signUp("Alice");
  eve = await h.signUp("Eve");
});

afterAll(async () => {
  await worker?.close();
  await owner?.close();
  await h?.close();
});

describe("stale-run sweeper", () => {
  it("hands off silent agents' runs in every organisation and leaves live ones alone", async () => {
    const pa = await project(alice, "Alpha");
    const pe = await project(eve, "Echo");
    const silentA = await runningAgent(alice, pa, "silent-a");
    const silentE = await runningAgent(eve, pe, "silent-e");
    const live = await runningAgent(alice, pa, "live");
    await silence(silentA.agentId, 600);
    await silence(silentE.agentId, 600);

    const sweeper = new StaleRunSweeper({ workerDb: worker.db, appDb: h.db.db });
    expect(await sweeper.sweep()).toBe(2);
    expect(await runStatus(silentA.runId)).toBe("abandoned");
    expect(await runStatus(silentE.runId)).toBe("abandoned");
    expect(await runStatus(live.runId)).toBe("running");

    // Same events as a next-task handoff, attributed to the run's own project.
    const events = await owner.db
      .select({ type: projectEvents.eventType, projectId: projectEvents.projectId, payload: projectEvents.payload })
      .from(projectEvents)
      .where(eq(projectEvents.correlationId, "stale-run-sweep"));
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(new Set(events.map((e) => e.projectId))).toEqual(new Set([pa, pe]));

    // The task is free again for the team.
    const task = await h.app.inject({ method: "GET", url: `/api/v1/projects/${pa}/tasks/${silentA.taskId}`, headers: alice.headers });
    expect(task.json().data.status).not.toBe("in_progress");

    // Nothing left to do.
    expect(await sweeper.sweep()).toBe(0);
  });

  it("gives the worker ids and heartbeat times only", async () => {
    const denied = async (query: ReturnType<typeof sql>) => {
      const error = await worker.db.execute(query).then(
        () => null,
        (e: unknown) => e as Error & { cause?: Error },
      );
      expect(error, "the worker was allowed").not.toBeNull();
      expect(String(error!.cause?.message ?? error!.message)).toMatch(/permission denied/);
    };
    await denied(sql`SELECT summary FROM agent_runs LIMIT 1`);
    await denied(sql`SELECT name FROM agents LIMIT 1`);
    await denied(sql`UPDATE agent_runs SET status = 'abandoned'`);
    await denied(sql`UPDATE agents SET status = 'offline'`);
    // Finished runs are invisible to it.
    const visible = await worker.db.execute<{ n: string }>(sql`SELECT count(*)::text AS n FROM agent_runs WHERE status <> 'running'`);
    expect(visible.rows[0]!.n).toBe("0");
  });
});
