import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, idempotencyKeys, outbox, runChangesetFiles, runChangesets, tasks, type DbHandle } from "@conflux/db";
import { TEST_OWNER_URL } from "@conflux/db/testing";
import { createHarness, idemKey, type Harness, type TestUser } from "../testing/harness";
import { RetentionSweeper } from "./retentionSweeper";

/**
 * Cross-tenant retention sweep on the worker role (migration 0009): expired changeset contents
 * in every organisation, old published outbox rows and expired idempotency keys — batch-limited,
 * and with nothing more than those grants.
 */
const WORKER_URL =
  process.env["CONFLUX_TEST_WORKER_DATABASE_URL"] ?? "postgres://conflux_worker:conflux_worker_dev@127.0.0.1:5432/conflux_test";

let h: Harness;
let worker: DbHandle;
let owner: DbHandle;
let alice: TestUser;
let eve: TestUser;

const api = (projectId: string, suffix: string) => `/api/v1/projects/${projectId}${suffix}`;

async function project(user: TestUser, name: string): Promise<string> {
  const res = await h.app.inject({ method: "POST", url: "/api/v1/projects", headers: { ...user.headers, "idempotency-key": idemKey() }, payload: { name } });
  return res.json().data.project_id as string;
}

/** A finished run that uploaded one changeset; returns the changeset and its task. */
async function changeset(user: TestUser, projectId: string, n: number): Promise<{ changesetId: string; taskId: string }> {
  const post = (suffix: string, payload: Record<string, unknown>) => h.app.inject({ method: "POST", url: api(projectId, suffix), headers: user.headers, payload });
  const reg = await post("/agents", { client_agent_id: `sweep-${n}`, device_id: "sweep-device", name: `Agent ${n}`, role: "backend" });
  expect([200, 201], reg.body).toContain(reg.statusCode);
  const agentId = reg.json().data.agent_id as string;
  const run = await post("/agent-runs", { agent_id: agentId, title: `Work ${n}` });
  expect(run.statusCode, run.body).toBe(201);
  const runId = run.json().data.run.run_id as string;
  const taskId = run.json().data.task.task_id as string;
  const claimed = await post("/claims", { agent_id: agentId, run_id: runId, resource_type: "file", resource_key: `src/f${n}.ts` });
  expect(claimed.statusCode, claimed.body).toBe(201);
  const up = await post(`/agent-runs/${runId}/changeset`, { kind: "complete", files: [{ path: `src/f${n}.ts`, op: "create", after_text: `export const f${n} = 1;\n` }] });
  expect(up.statusCode, up.body).toBe(201);
  expect((await post(`/agent-runs/${runId}/finish`, { outcome: "completed", summary: "done" })).statusCode).toBe(200);
  return { changesetId: up.json().data.changeset_id as string, taskId };
}

const backdateTask = (taskId: string, days: number) =>
  owner.db.update(tasks).set({ completedAt: sql`now() - make_interval(days => ${days})`, updatedAt: sql`now() - make_interval(days => ${days})` }).where(eq(tasks.id, taskId));

async function filesOf(changesetId: string): Promise<number> {
  return (await owner.db.select({ p: runChangesetFiles.path }).from(runChangesetFiles).where(eq(runChangesetFiles.changesetId, changesetId))).length;
}
async function expiresAt(changesetId: string): Promise<Date | null> {
  const [row] = await owner.db.select({ e: runChangesets.expiresAt }).from(runChangesets).where(eq(runChangesets.id, changesetId));
  return row?.e ?? null;
}

beforeAll(async () => {
  h = await createHarness();
  worker = createDb(WORKER_URL, { max: 2 });
  owner = createDb(TEST_OWNER_URL, { max: 2 });
  alice = await h.signUp("Alice");
  eve = await h.signUp("Eve"); // another organisation
});

afterAll(async () => {
  await worker?.close();
  await owner?.close();
  await h?.close();
});

describe("retention sweeper (worker role)", () => {
  it("drops expired changeset contents across organisations, in batches, and keeps the rest", async () => {
    const pa = await project(alice, "Alpha");
    const pe = await project(eve, "Echo");
    const old1 = await changeset(alice, pa, 1);
    const old2 = await changeset(eve, pe, 2);
    const recent = await changeset(alice, pa, 3);
    await backdateTask(old1.taskId, 31);
    await backdateTask(old2.taskId, 45);
    await backdateTask(recent.taskId, 5);

    // Batch limit: one changeset per pass.
    const sweeper = new RetentionSweeper({ db: worker.db, batchSize: 1 });
    const first = await sweeper.sweep();
    expect(first.changesetsExpired).toBe(1);
    expect(first.changesetFilesPurged).toBe(1);
    // The oldest-created first (old1 was uploaded first).
    expect(await expiresAt(old1.changesetId)).not.toBeNull();
    expect(await filesOf(old1.changesetId)).toBe(0);
    expect(await filesOf(old2.changesetId)).toBe(1);

    const second = await sweeper.sweep();
    expect(second.changesetsExpired).toBe(1);
    expect(await filesOf(old2.changesetId)).toBe(0);
    // expires_at = when the work item finished + retention.
    const expected = Date.now() - 45 * 86_400_000 + 30 * 86_400_000;
    expect(Math.abs((await expiresAt(old2.changesetId))!.getTime() - expected)).toBeLessThan(60_000);

    // Within retention: untouched; nothing left to do.
    expect((await sweeper.sweep()).changesetsExpired).toBe(0);
    expect(await expiresAt(recent.changesetId)).toBeNull();
    expect(await filesOf(recent.changesetId)).toBe(1);

    // Readers are told the contents are gone (same answer as after a request-time purge).
    const read = await h.app.inject({ method: "GET", url: api(pa, `/changesets/${old1.changesetId}`), headers: alice.headers });
    expect(read.statusCode, read.body).toBe(410);
    expect(read.json().error.details.reason).toBe("expired");
  });

  it("deletes old published outbox rows and expired idempotency keys only", async () => {
    const pa = await project(alice, "Outbox");
    await h.app.inject({ method: "POST", url: api(pa, "/tasks"), headers: { ...alice.headers, "idempotency-key": idemKey() }, payload: { title: "t" } });
    const rows = await owner.db.select({ id: outbox.id }).from(outbox).orderBy(outbox.id);
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const [oldA, oldB, recentRow, ...rest] = rows.map((r) => r.id);
    await owner.db.update(outbox).set({ publishedAt: sql`now() - interval '8 days'` }).where(inArray(outbox.id, [oldA!, oldB!]));
    await owner.db.update(outbox).set({ publishedAt: sql`now() - interval '1 day'` }).where(eq(outbox.id, recentRow!));

    const keys = await owner.db.select({ actorId: idempotencyKeys.actorId, key: idempotencyKeys.key }).from(idempotencyKeys);
    expect(keys.length).toBeGreaterThanOrEqual(2);
    await owner.db
      .update(idempotencyKeys)
      .set({ expiresAt: sql`now() - interval '1 minute'` })
      .where(sql`(${idempotencyKeys.actorId}, ${idempotencyKeys.key}) = (${keys[0]!.actorId}, ${keys[0]!.key})`);

    const result = await new RetentionSweeper({ db: worker.db, batchSize: 100 }).sweep();
    expect(result.outboxDeleted).toBe(2);
    expect(result.idempotencyKeysDeleted).toBe(1);
    const left = (await owner.db.select({ id: outbox.id }).from(outbox)).map((r) => r.id);
    expect(left).not.toContain(oldA);
    expect(left).not.toContain(oldB);
    expect(left).toContain(recentRow);
    for (const id of rest) expect(left).toContain(id); // unpublished rows stay
    expect((await owner.db.select({ k: idempotencyKeys.key }).from(idempotencyKeys)).length).toBe(keys.length - 1);
  });

  it("gives the worker nothing beyond the sweep: no contents, no titles, no response bodies, no live changesets", async () => {
    const pa = await project(alice, "Locked");
    const live = await changeset(alice, pa, 9);
    const denied = async (query: ReturnType<typeof sql>) => {
      const error = await worker.db.execute(query).then(
        () => null,
        (e: unknown) => e as Error & { cause?: Error },
      );
      expect(error, "the worker was allowed").not.toBeNull();
      expect(String(error!.cause?.message ?? error!.message)).toMatch(/permission denied/);
    };
    await denied(sql`SELECT after_text FROM run_changeset_files LIMIT 1`);
    await denied(sql`SELECT title FROM tasks LIMIT 1`);
    await denied(sql`SELECT response_body FROM idempotency_keys LIMIT 1`);
    await denied(sql`UPDATE run_changesets SET kind = 'partial'`);
    await denied(sql`UPDATE tasks SET status = 'done'`);
    await denied(sql`INSERT INTO run_changeset_files (changeset_id, organization_id, path, op, size) VALUES ('x', 'y', 'z', 'delete', 0)`);
    await denied(sql`SELECT name FROM projects LIMIT 1`);
    // Row policies: contents of a changeset that is not expired cannot be deleted.
    const removed = await worker.db.execute(sql`DELETE FROM run_changeset_files WHERE changeset_id = ${live.changesetId}`);
    expect(removed.rowCount).toBe(0);
    expect(await filesOf(live.changesetId)).toBe(1);
    // Unfinished tasks are invisible to it.
    const visible = await worker.db.execute<{ n: string }>(sql`SELECT count(*)::text AS n FROM tasks WHERE status NOT IN ('done', 'cancelled')`);
    expect(visible.rows[0]!.n).toBe("0");
  });
});
