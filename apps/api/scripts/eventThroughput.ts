/**
 * Micro-benchmark for the per-project event-sequence lock (docs/ops/load-test.md).
 *
 *   cd apps/api && npx tsx scripts/eventThroughput.ts [--writers 20] [--seconds 15] [--work 4]
 *
 * `--writers` concurrent transactions write to ONE project. Each transaction makes `--work`
 * extra read round trips besides its event, like a handler that writes its event and then
 * builds its response. Two modes run back to back on a fresh `conflux_test` (it is reset):
 *   - inline:   the event is appended first (lock taken), then the work runs under the lock;
 *   - deferred: the event is queued and written right before commit (`withTenant` default).
 */
import { sql } from "drizzle-orm";
import { withTenant, type Tenant } from "../src/authz/access";
import { appendEvent, queueEvent, type AppendEventInput } from "../src/events/eventStore";
import { createHarness, idemKey } from "../src/testing/harness";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const WRITERS = Number(args.get("writers") ?? 20);
const SECONDS = Number(args.get("seconds") ?? 15);
const WORK = Number(args.get("work") ?? 4);

async function main(): Promise<void> {
  const h = await createHarness([], { poolMax: WRITERS + 2 });
  const user = await h.signUp("Bench");
  const tenant: Tenant = { userId: user.userId, orgIds: [user.orgId], orgRoles: new Map([[user.orgId, "owner"]]) };
  const created = await h.app.inject({
    method: "POST",
    url: "/api/v1/projects",
    headers: { ...user.headers, "idempotency-key": idemKey() },
    payload: { name: "Bench" },
  });
  const projectId = created.json().data.project_id as string;
  const input = (n: number): AppendEventInput => ({
    organizationId: user.orgId,
    projectId,
    type: "bench.event",
    actor: { type: "human", id: user.userId },
    payload: { n },
    activity: { resourceType: "bench", resourceId: String(n), summary: `bench ${n}` },
  });

  for (const mode of ["inline", "deferred"] as const) {
    let commits = 0;
    const latencies: number[] = [];
    const deadline = Date.now() + SECONDS * 1000;
    await Promise.all(
      Array.from({ length: WRITERS }, async () => {
        while (Date.now() < deadline) {
          const t0 = performance.now();
          await withTenant(h.db.db, tenant, async (tx) => {
            if (mode === "inline") await appendEvent(tx, input(commits));
            else await queueEvent(tx, input(commits));
            for (let i = 0; i < WORK; i += 1) await tx.execute(sql`SELECT count(*) FROM tasks WHERE project_id = ${projectId}`);
          });
          latencies.push(performance.now() - t0);
          commits += 1;
        }
      }),
    );
    latencies.sort((a, b) => a - b);
    const p = (q: number) => latencies[Math.min(latencies.length - 1, Math.floor((q / 100) * latencies.length))]!.toFixed(0);
    console.log(`${mode.padEnd(9)} ${WRITERS} writers, ${WORK} reads/tx: ${(commits / SECONDS).toFixed(1)} writes/s, p50 ${p(50)} ms, p95 ${p(95)} ms`);
  }
  await h.close();
  process.exit(0);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
