import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, outbox, type DbHandle } from "@conflux/db";
import { TEST_OWNER_URL } from "@conflux/db/testing";
import { createHarness, idemKey, type Harness, type TestUser } from "../testing/harness";
import { outboxFamilies } from "./sources";

/**
 * Outbox backlog metrics on the worker role (the only role whose RLS policy sees every
 * tenant's outbox rows): pending count and the age of the oldest unpublished event.
 */
const WORKER_URL =
  process.env["CONFLUX_TEST_WORKER_DATABASE_URL"] ?? "postgres://conflux_worker:conflux_worker_dev@127.0.0.1:5432/conflux_test";

let h: Harness;
let worker: DbHandle;
let owner: DbHandle;
let alice: TestUser;
let bob: TestUser;

beforeAll(async () => {
  h = await createHarness();
  worker = createDb(WORKER_URL, { max: 2 });
  owner = createDb(TEST_OWNER_URL, { max: 2 });
  alice = await h.signUp("alice");
  bob = await h.signUp("bob");
});

afterAll(async () => {
  await worker?.close();
  await owner?.close();
  await h?.close();
});

const sample = (families: Awaited<ReturnType<typeof outboxFamilies>>, name: string) => families.find((f) => f.name === name)?.samples[0]?.value;

describe("outbox metrics", () => {
  it("counts unpublished events across tenants and reports the oldest one's age", async () => {
    for (const user of [alice, bob]) {
      const res = await h.app.inject({ method: "POST", url: "/api/v1/projects", headers: { ...user.headers, "idempotency-key": idemKey() }, payload: { name: "Metrics" } });
      expect(res.statusCode, res.body).toBe(201);
    }
    const rows = await owner.db.select({ id: outbox.id, organizationId: outbox.organizationId }).from(outbox).orderBy(outbox.id);
    expect(new Set(rows.map((r) => r.organizationId)).size).toBe(2);
    const [first, ...rest] = rows;
    // One old pending event; one already published (not counted).
    await owner.db.update(outbox).set({ createdAt: sql`now() - interval '90 seconds'` }).where(eq(outbox.id, first!.id));
    await owner.db.update(outbox).set({ publishedAt: sql`now()` }).where(eq(outbox.id, rest.at(-1)!.id));

    const families = await outboxFamilies(worker.db);
    expect(sample(families, "conflux_outbox_metrics_up")).toBe(1);
    expect(sample(families, "conflux_outbox_pending_events")).toBe(rows.length - 1);
    expect(sample(families, "conflux_outbox_oldest_pending_age_seconds")).toBeGreaterThanOrEqual(90);
    expect(sample(families, "conflux_outbox_oldest_pending_age_seconds")).toBeLessThan(600);
    expect(sample(families, "conflux_outbox_max_attempts")).toBe(0);

    await owner.db.update(outbox).set({ publishedAt: sql`now()` });
    const drained = await outboxFamilies(worker.db);
    expect(sample(drained, "conflux_outbox_pending_events")).toBe(0);
    expect(sample(drained, "conflux_outbox_oldest_pending_age_seconds")).toBe(0);
  });
});
