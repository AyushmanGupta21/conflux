/**
 * Load test: N people × M agents working through the real API over HTTP.
 *
 *   cd apps/api && npx tsx scripts/loadTest.ts [--people 10] [--agents 4] [--team-size 5]
 *     [--duration 180] [--refresh 5] [--pool 20] [--team-mode combined|legacy] [--out result.json]
 *
 * What it runs: the same Fastify app, routes, auth, RLS role (`conflux_app`) and pool as
 * the API process, listening on a real port, against the integration database
 * (`conflux_test`, RESET at start — never point it at a database you care about). People are
 * signed in through the same SessionService path the integration tests use (only the IdP
 * leg is skipped). Each person's desktop refreshes the Team view every `--refresh` seconds
 * (`combined`: GET /team/view, `scope=view` every 4th refresh and `scope=status` otherwise;
 * `legacy`: the ~9 list calls the desktop made before) and adds a ready task now and then.
 * Each agent registers, heartbeats every 20 s, asks for its next task (or starts a run with
 * a title when there is none), claims two files, "works" 5–15 s, uploads a small changeset and
 * finishes the run.
 *
 * Reports p50/p95/p99 per route, error rate, and pool waits (sampled every 50 ms), plus
 * per-table sequential vs index scans from pg_stat_user_tables to spot missing indexes.
 */
import { performance } from "node:perf_hooks";
import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createDb } from "@conflux/db";
import { TEST_OWNER_URL } from "@conflux/db/testing";
import { createHarness, type TestUser } from "../src/testing/harness";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const num = (name: string, fallback: number) => (args.has(name) ? Number(args.get(name)) : fallback);
const PEOPLE = num("people", 10);
const AGENTS = num("agents", 4);
const TEAM_SIZE = num("team-size", 5);
const DURATION_S = num("duration", 180);
const REFRESH_S = num("refresh", 5);
const POOL = num("pool", 20);
const TEAM_MODE = (args.get("team-mode") ?? "combined") as "combined" | "legacy";
const HEARTBEAT_S = 20;

// ---------------------------------------------------------------- measurement

const samples = new Map<string, number[]>();
const errors = new Map<string, number>();
let requests = 0;
let failed = 0;

function routeKey(method: string, path: string): string {
  return `${method} ${path
    .replace(/\?.*$/, (q) => (q.includes("scope=") ? `?scope=${/scope=(\w+)/.exec(q)?.[1]}` : q.includes("status=") ? `?status=${/status=(\w+)/.exec(q)?.[1]}` : ""))
    .replace(/(proj|agt|run|task|clm|dep|cs|msg|doc)_[0-9A-Z]{26}/g, ":$1")}`;
}

let base = "";
async function call(user: TestUser, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  const key = routeKey(method, path);
  const started = performance.now();
  requests += 1;
  let status = 0;
  let json: any = null;
  try {
    const res = await fetch(`${base}/api/v1${path}`, {
      method,
      headers: { authorization: user.headers["authorization"]!, ...(body ? { "content-type": "application/json" } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    status = res.status;
    json = await res.json().catch(() => null);
  } catch {
    status = 0;
  }
  const ms = performance.now() - started;
  if (!samples.has(key)) samples.set(key, []);
  samples.get(key)!.push(ms);
  // 409s are expected answers (another agent took the task first), not failures.
  if (status === 0 || status >= 500 || status === 429 || (status >= 400 && status !== 409 && status !== 404)) {
    failed += 1;
    errors.set(`${key} → ${status} ${json?.error?.code ?? ""}`, (errors.get(`${key} → ${status} ${json?.error?.code ?? ""}`) ?? 0) + 1);
  }
  return { status, json };
}

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms: number) => ms * (0.75 + Math.random() * 0.5);
let idem = 0;
const idemKey = () => `op_load_${Date.now()}_${(idem += 1)}`;

// ---------------------------------------------------------------- workload

async function main(): Promise<void> {
  console.log(`load test: ${PEOPLE} people × ${AGENTS} agents, teams of ${TEAM_SIZE}, ${DURATION_S}s, refresh ${REFRESH_S}s, pool ${POOL}, team view ${TEAM_MODE}`);
  const h = await createHarness([], { poolMax: POOL });
  await h.app.listen({ host: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${(h.app.server.address() as AddressInfo).port}`;

  const people: TestUser[] = [];
  for (let i = 0; i < PEOPLE; i += 1) people.push(await h.signUp(`Person${i}`));
  const projectOf = new Map<TestUser, string>();
  for (let t = 0; t * TEAM_SIZE < PEOPLE; t += 1) {
    const team = people.slice(t * TEAM_SIZE, (t + 1) * TEAM_SIZE);
    const owner = team[0]!;
    const created = await call(owner, "POST", "/projects", { name: `Load team ${t}` }, { "idempotency-key": idemKey() });
    const projectId = created.json.data.project_id as string;
    for (const member of team.slice(1)) await call(owner, "POST", `/projects/${projectId}/members`, { user_id: member.userId, role: "developer" });
    for (const member of team) projectOf.set(member, projectId);
    for (let k = 0; k < 20; k += 1) {
      await call(owner, "POST", `/projects/${projectId}/tasks`, { title: `Seed task ${k}`, status: "ready" }, { "idempotency-key": idemKey() });
    }
  }
  // Setup traffic is not part of the measurement.
  samples.clear();
  errors.clear();
  requests = 0;
  failed = 0;

  const deadline = Date.now() + DURATION_S * 1000;
  const running = () => Date.now() < deadline;

  // Pool pressure, sampled.
  const pool = h.db.pool;
  let poolSamples = 0;
  let waitingSamples = 0;
  let waitingSum = 0;
  let waitingMax = 0;
  let busyMax = 0;
  const sampler = setInterval(() => {
    poolSamples += 1;
    const waiting = pool.waitingCount;
    waitingSum += waiting;
    if (waiting > 0) waitingSamples += 1;
    waitingMax = Math.max(waitingMax, waiting);
    busyMax = Math.max(busyMax, pool.totalCount - pool.idleCount);
  }, 50);

  // Backends waiting on a row lock (the project event-sequence lock shows up as
  // Lock:transactionid / Lock:tuple), sampled every 250 ms over a separate owner connection.
  const observerDb = createDb(TEST_OWNER_URL, { max: 1 });
  const observer = observerDb.pool;
  let lockSamples = 0;
  let lockWaitSum = 0;
  let lockWaitMax = 0;
  let observing = false;
  const lockSampler = setInterval(() => {
    if (observing) return;
    observing = true;
    observer
      .query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IN ('transactionid', 'tuple')",
      )
      .then((r) => {
        const n = r.rows[0]?.n ?? 0;
        lockSamples += 1;
        lockWaitSum += n;
        lockWaitMax = Math.max(lockWaitMax, n);
      })
      .catch(() => undefined)
      .finally(() => {
        observing = false;
      });
  }, 250);

  // Table scan counters before/after (statistics views need no special role).
  type TableRow = { relname: string; seq_scan: string; seq_tup_read: string; idx_scan: string | null; n_live_tup: string };
  const tableStats = async () =>
    new Map(
      (await pool.query<TableRow>("SELECT relname, seq_scan, seq_tup_read, idx_scan, n_live_tup FROM pg_stat_user_tables")).rows.map((r) => [r.relname, r]),
    );
  const tablesBefore = await tableStats();

  async function teamView(person: TestUser, projectId: string, n: number): Promise<void> {
    const p = `/projects/${projectId}`;
    if (TEAM_MODE === "combined") {
      await call(person, "GET", `${p}/team/view?scope=${n % 4 === 0 ? "view" : "status"}`);
      return;
    }
    const lists = [
      `${p}/agents`,
      `${p}/agent-runs?status=running&limit=200`,
      `${p}/claims`,
      `${p}/dependencies`,
      `${p}/tasks?status=ready&limit=50`,
    ];
    if (n % 4 === 0) lists.push(`${p}/agent-runs?limit=50`, `${p}/tasks?limit=200`, `${p}/messages?limit=100`, `${p}/changesets?limit=100`);
    await Promise.all(lists.map((url) => call(person, "GET", url)));
  }

  async function personLoop(person: TestUser, index: number): Promise<void> {
    const projectId = projectOf.get(person)!;
    await sleep(Math.random() * REFRESH_S * 1000);
    let n = 0;
    let nextTask = Date.now() + jitter(20_000);
    while (running()) {
      await teamView(person, projectId, n);
      n += 1;
      if (Date.now() > nextTask) {
        nextTask = Date.now() + jitter(20_000);
        await call(person, "POST", `/projects/${projectId}/tasks`, { title: `Task from person ${index} #${n}`, status: "ready" }, { "idempotency-key": idemKey() });
      }
      await sleep(jitter(REFRESH_S * 1000));
    }
  }

  async function agentLoop(person: TestUser, personIndex: number, agentIndex: number): Promise<void> {
    const projectId = projectOf.get(person)!;
    const p = `/projects/${projectId}`;
    const reg = await call(person, "POST", `${p}/agents`, {
      client_agent_id: `load-${personIndex}-${agentIndex}`,
      device_id: `device-${personIndex}`,
      name: `Agent ${personIndex}.${agentIndex}`,
      role: "backend",
    });
    const agentId = reg.json?.data?.agent_id as string | undefined;
    if (!agentId) return;
    let lastBeat = Date.now();
    const heartbeat = async () => {
      if (Date.now() - lastBeat >= HEARTBEAT_S * 1000) {
        lastBeat = Date.now();
        await call(person, "POST", `${p}/agents/${agentId}/heartbeat`, { status: "working" });
      }
    };
    let cycle = 0;
    await sleep(Math.random() * 3000);
    while (running()) {
      cycle += 1;
      let runId: string | null = null;
      const next = await call(person, "POST", `${p}/agents/${agentId}/next-task`);
      runId = next.json?.data?.run?.run_id ?? null;
      if (!runId) {
        const started = await call(person, "POST", `${p}/agent-runs`, { agent_id: agentId, title: `Ad-hoc work ${personIndex}.${agentIndex}.${cycle}` }, { "idempotency-key": idemKey() });
        runId = started.json?.data?.run?.run_id ?? null;
      }
      if (!runId) {
        await heartbeat();
        await sleep(jitter(3000));
        continue;
      }
      for (const file of [`src/agent${personIndex}_${agentIndex}/a${cycle}.ts`, `src/agent${personIndex}_${agentIndex}/b${cycle}.ts`]) {
        await call(person, "POST", `${p}/claims`, { agent_id: agentId, run_id: runId, resource_type: "file", resource_key: file });
      }
      const workUntil = Date.now() + 5000 + Math.random() * 10_000;
      while (Date.now() < workUntil && running()) {
        await heartbeat();
        await sleep(1000);
      }
      await call(
        person,
        "POST",
        `${p}/agent-runs/${runId}/changeset`,
        {
          kind: "complete",
          files: [
            { path: `src/agent${personIndex}_${agentIndex}/a${cycle}.ts`, op: "create", after_text: `export const a${cycle} = ${cycle};\n`.repeat(20) },
            { path: `src/agent${personIndex}_${agentIndex}/b${cycle}.ts`, op: "create", after_text: `export const b${cycle} = "${"x".repeat(200)}";\n` },
          ],
        },
        { "idempotency-key": idemKey() },
      );
      await call(person, "POST", `${p}/agent-runs/${runId}/finish`, { outcome: "completed", summary: `cycle ${cycle}` });
    }
  }

  const started = Date.now();
  await Promise.all([
    ...people.map((person, i) => personLoop(person, i)),
    ...people.flatMap((person, i) => Array.from({ length: AGENTS }, (_, j) => agentLoop(person, i, j))),
  ]);
  const elapsed = (Date.now() - started) / 1000;
  clearInterval(sampler);
  clearInterval(lockSampler);

  // Stats are published with a short delay.
  await sleep(1500);
  const tablesAfter = await tableStats();
  const tables = {
    rows: [...tablesAfter.values()]
      .map((t) => {
        const b = tablesBefore.get(t.relname);
        const d = (k: "seq_scan" | "seq_tup_read" | "idx_scan") => String(Number(t[k] ?? 0) - Number(b?.[k] ?? 0));
        return { relname: t.relname, seq_scan: d("seq_scan"), seq_tup_read: d("seq_tup_read"), idx_scan: d("idx_scan"), n_live_tup: t.n_live_tup };
      })
      .sort((x, y) => Number(y.seq_tup_read) - Number(x.seq_tup_read))
      .slice(0, 12),
  };

  // Events appended per project during the measured window, and the gap-free invariant
  // (every project's sequences are exactly 1..max).
  const eventRows = (
    await observer.query<{ project_id: string; n: string; max: string; in_window: string }>(
      `SELECT project_id, count(*)::text AS n, max(sequence)::text AS max,
              count(*) FILTER (WHERE created_at >= to_timestamp($1 / 1000.0))::text AS in_window
         FROM project_events GROUP BY project_id ORDER BY project_id`,
      [started],
    )
  ).rows;
  await observerDb.close();
  const events = eventRows.map((r) => ({
    projectId: r.project_id,
    total: Number(r.n),
    maxSequence: Number(r.max),
    gapFree: Number(r.n) === Number(r.max),
    inWindow: Number(r.in_window),
    perS: Number(r.in_window) / elapsed,
  }));

  const routes = [...samples]
    .map(([route, list]) => {
      const sorted = [...list].sort((a, b) => a - b);
      return { route, count: sorted.length, p50: pct(sorted, 50), p95: pct(sorted, 95), p99: pct(sorted, 99), max: sorted.at(-1) ?? 0 };
    })
    .sort((a, b) => b.count - a.count);
  const result = {
    config: { people: PEOPLE, agents: AGENTS, teamSize: TEAM_SIZE, durationS: DURATION_S, refreshS: REFRESH_S, pool: POOL, teamMode: TEAM_MODE },
    elapsedS: elapsed,
    requests,
    requestsPerS: requests / elapsed,
    errorRate: requests ? failed / requests : 0,
    errors: Object.fromEntries(errors),
    pool: {
      max: POOL,
      busyMax,
      waitingMax,
      waitingMean: poolSamples ? waitingSum / poolSamples : 0,
      samplesWithWaiters: poolSamples ? waitingSamples / poolSamples : 0,
    },
    lockWait: { mean: lockSamples ? lockWaitSum / lockSamples : 0, max: lockWaitMax },
    events,
    routes,
    tables: tables.rows,
  };

  const f = (n: number) => n.toFixed(1).padStart(8);
  console.log(`\n${requests} requests in ${elapsed.toFixed(0)}s (${result.requestsPerS.toFixed(1)}/s), error rate ${(result.errorRate * 100).toFixed(2)}%`);
  console.log(
    `pool: max ${POOL}, busy max ${busyMax}, waiting max ${waitingMax}, waiting mean ${result.pool.waitingMean.toFixed(2)}, ` +
      `samples with waiters ${(result.pool.samplesWithWaiters * 100).toFixed(1)}%`,
  );
  console.log(`row-lock waiters: mean ${result.lockWait.mean.toFixed(2)}, max ${lockWaitMax}`);
  for (const e of events) {
    console.log(`events ${e.projectId}: ${e.inWindow} in window (${e.perS.toFixed(2)}/s), sequences 1..${e.maxSequence} ${e.gapFree ? "gap-free" : "HAVE GAPS"}`);
  }
  console.log(`\n${"route".padEnd(64)}${"count".padStart(7)}${"p50".padStart(8)}${"p95".padStart(8)}${"p99".padStart(8)}${"max".padStart(8)}  (ms)`);
  for (const r of routes) console.log(`${r.route.padEnd(64)}${String(r.count).padStart(7)}${f(r.p50)}${f(r.p95)}${f(r.p99)}${f(r.max)}`);
  if (errors.size > 0) {
    console.log("\nerrors:");
    for (const [k, v] of errors) console.log(`  ${v} × ${k}`);
  }
  console.log("\ntables by rows read sequentially:");
  for (const t of tables.rows) console.log(`  ${t.relname.padEnd(28)} seq_scan ${t.seq_scan.padStart(7)}  seq_tup_read ${t.seq_tup_read.padStart(10)}  idx_scan ${(t.idx_scan ?? "-").padStart(8)}  rows ${t.n_live_tup}`);
  if (args.get("out")) writeFileSync(args.get("out")!, JSON.stringify(result, null, 2));

  await h.close();
  process.exit(0);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
