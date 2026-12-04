import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityItems, createDb, outbox, projectEvents, projects } from "@conflux/db";
import { TEST_OWNER_URL } from "@conflux/db/testing";
import { withTenant, type Tenant } from "../authz/access";
import { createHarness, idemKey, type Harness, type TestUser } from "../testing/harness";
import { appendEvent, queueEvent, type AppendEventInput } from "./eventStore";

/**
 * Event sequence guarantees under concurrency (load-test follow-up, docs/ops/load-test.md):
 * events are written at the end of each transaction, and parallel writers to one project must
 * still get unique, contiguous sequences, visible in commit order, so a reader that follows the
 * `after_sequence` cursor never misses one.
 */
let h: Harness;
let alice: TestUser;
let tenant: Tenant;
let projectId: string;

beforeAll(async () => {
  h = await createHarness([], { poolMax: 12 });
  alice = await h.signUp("Alice");
  tenant = { userId: alice.userId, orgIds: [alice.orgId], orgRoles: new Map([[alice.orgId, "owner"]]) };
  const res = await h.app.inject({
    method: "POST",
    url: "/api/v1/projects",
    headers: { ...alice.headers, "idempotency-key": idemKey() },
    payload: { name: "Ordering" },
  });
  expect(res.statusCode).toBe(201);
  projectId = res.json().data.project_id;
});

afterAll(async () => {
  await h?.close();
});

function input(label: string): AppendEventInput {
  return {
    organizationId: alice.orgId,
    projectId,
    type: "test.event",
    actor: { type: "human", id: alice.userId },
    payload: { label },
    activity: { resourceType: "test", resourceId: label, summary: label },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function head(): Promise<number> {
  const owner = createDb(TEST_OWNER_URL, { max: 1 });
  try {
    const [p] = await owner.db.select({ seq: projects.eventSequence }).from(projects).where(eq(projects.id, projectId));
    return Number(p!.seq);
  } finally {
    await owner.close();
  }
}

/** Follows the REST replay cursor the way a client does; returns every sequence it saw. */
async function readAll(after: number, until: () => boolean): Promise<Array<{ sequence: number; label: string }>> {
  const seen: Array<{ sequence: number; label: string }> = [];
  let cursor = after;
  for (;;) {
    const done = until();
    const res = await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}/events?after_sequence=${cursor}&limit=200`, headers: alice.headers });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    for (const e of body.data as Array<{ sequence: number; payload: { label: string } }>) seen.push({ sequence: e.sequence, label: e.payload.label });
    cursor = body.meta.next_after;
    if (done && !body.meta.has_more) return seen;
    if (!body.meta.has_more) await sleep(5);
  }
}

describe("event sequences under parallel writers", () => {
  it("are unique, contiguous and in commit order; a cursor reader misses none", async () => {
    const start = await head();
    const writers = 24;
    let finished = false;
    const reader = readAll(start, () => finished);

    // Each writer queues 1-3 events, sometimes mixed with an immediate append, and keeps
    // working (sleeping) after queueing so transactions overlap and commit out of start order.
    const expected: string[][] = [];
    await Promise.all(
      Array.from({ length: writers }, async (_, w) => {
        const labels: string[] = [];
        await withTenant(h.db.db, tenant, async (tx) => {
          const count = 1 + (w % 3);
          for (let i = 0; i < count; i += 1) {
            const label = `w${w}-e${i}`;
            labels.push(label);
            if (w % 5 === 0 && i === count - 1) {
              const appended = await appendEvent(tx, input(label));
              expect(appended.sequence).toBeGreaterThan(start);
            } else {
              await queueEvent(tx, input(label));
            }
            await sleep(Math.random() * 20);
          }
        });
        expected.push(labels);
      }),
    );
    finished = true;
    const seen = await reader;
    const total = expected.reduce((n, l) => n + l.length, 0);

    // Contiguous, unique, nothing missed by the cursor reader.
    expect(seen.map((s) => s.sequence)).toEqual(Array.from({ length: total }, (_, i) => start + i + 1));
    expect(await head()).toBe(start + total);

    // One transaction's events are consecutive and keep their append order.
    const bySeq = new Map(seen.map((s) => [s.label, s.sequence]));
    for (const labels of expected) {
      const seqs = labels.map((l) => bySeq.get(l)!);
      expect(seqs).toEqual(seqs.map((_, i) => seqs[0]! + i));
    }

    // Outbox and activity rows carry the same sequences.
    const owner = createDb(TEST_OWNER_URL, { max: 1 });
    try {
      const events = await owner.db.select().from(projectEvents).where(eq(projectEvents.projectId, projectId)).orderBy(asc(projectEvents.sequence));
      const out = await owner.db.select().from(outbox).where(eq(outbox.projectId, projectId)).orderBy(asc(outbox.sequence));
      const acts = await owner.db.select().from(activityItems).where(eq(activityItems.projectId, projectId)).orderBy(asc(activityItems.sequence));
      expect(out.map((o) => [o.eventId, Number(o.sequence), (o.payload as { sequence: number }).sequence])).toEqual(
        events.map((e) => [e.eventId, Number(e.sequence), Number(e.sequence)]),
      );
      expect(acts.map((a) => [a.eventId, Number(a.sequence)])).toEqual(events.map((e) => [e.eventId, Number(e.sequence)]));
    } finally {
      await owner.close();
    }
  });

  it("writes nothing and leaves no gap when the transaction fails", async () => {
    const start = await head();
    await expect(
      withTenant(h.db.db, tenant, async (tx) => {
        await queueEvent(tx, input("rolled-back"));
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await head()).toBe(start);
    await withTenant(h.db.db, tenant, (tx) => queueEvent(tx, input("after-rollback")));
    expect(await head()).toBe(start + 1);
  });

  it("does not write events for a project the caller cannot see (RLS)", async () => {
    const mallory = await h.signUp("Mallory");
    const outsider: Tenant = { userId: mallory.userId, orgIds: [mallory.orgId], orgRoles: new Map([[mallory.orgId, "owner"]]) };
    const start = await head();
    await expect(withTenant(h.db.db, outsider, (tx) => queueEvent(tx, { ...input("forged"), organizationId: mallory.orgId }))).rejects.toThrow();
    expect(await head()).toBe(start);
  });
});
