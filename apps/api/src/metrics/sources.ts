import { sql } from "drizzle-orm";
import type { Database } from "@conflux/db";
import type { MetricFamily } from "./prometheus";

/** The pg.Pool counters we export (structural, so tests need no real pool). */
export interface PoolStats {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  options: { max?: number | undefined };
}

/** Connection-pool gauges per named pool (`app`, `worker`): fixed names, no connection strings. */
export function poolFamilies(pools: Readonly<Record<string, PoolStats>>): MetricFamily[] {
  const entries = Object.entries(pools);
  const family = (name: string, help: string, pick: (p: PoolStats) => number): MetricFamily => ({
    name,
    help,
    type: "gauge",
    samples: entries.map(([pool, p]) => ({ labels: { pool }, value: pick(p) })),
  });
  return [
    family("conflux_db_pool_connections", "Open Postgres connections in the pool.", (p) => p.totalCount),
    family("conflux_db_pool_idle_connections", "Idle Postgres connections in the pool.", (p) => p.idleCount),
    family("conflux_db_pool_waiting_requests", "Requests queued for a pooled connection (sustained > 0 = pool exhaustion).", (p) => p.waitingCount),
    family("conflux_db_pool_max_connections", "Configured pool size.", (p) => p.options.max ?? 10),
  ];
}

const OUTBOX_QUERY_TIMEOUT_MS = 2_000;

/**
 * Outbox backlog across tenants, on the worker role (the only role whose RLS policy sees every
 * outbox row). Uses the pending partial index; a failed or slow query reports `_up 0` instead
 * of failing the scrape.
 */
export async function outboxFamilies(db: Database): Promise<MetricFamily[]> {
  let up = 0;
  let pending = 0;
  let oldest = 0;
  let maxAttempts = 0;
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      db.execute<{ pending: number; oldest_s: number; max_attempts: number }>(sql`
        SELECT count(*)::int AS pending,
               coalesce(extract(epoch FROM now() - min(created_at)), 0)::float8 AS oldest_s,
               coalesce(max(attempts), 0)::int AS max_attempts
        FROM outbox WHERE published_at IS NULL`),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), OUTBOX_QUERY_TIMEOUT_MS);
      }),
    ]);
    const row = result.rows[0];
    if (row) {
      pending = Number(row.pending);
      oldest = Math.max(0, Number(row.oldest_s));
      maxAttempts = Number(row.max_attempts);
      up = 1;
    }
  } catch {
    up = 0;
  } finally {
    if (timer) clearTimeout(timer);
  }
  return [
    { name: "conflux_outbox_metrics_up", help: "1 if the outbox backlog query succeeded on this scrape.", type: "gauge", samples: [{ value: up }] },
    { name: "conflux_outbox_pending_events", help: "Committed events not yet published to NATS.", type: "gauge", samples: [{ value: pending }] },
    { name: "conflux_outbox_oldest_pending_age_seconds", help: "Age of the oldest unpublished event (0 when none).", type: "gauge", samples: [{ value: oldest }] },
    { name: "conflux_outbox_max_attempts", help: "Highest publish attempt count among unpublished events.", type: "gauge", samples: [{ value: maxAttempts }] },
  ];
}

export function realtimeFamilies(input: { connections: number; natsConnected: boolean }): MetricFamily[] {
  return [
    { name: "conflux_realtime_connections", help: "Open realtime WebSocket connections on this instance.", type: "gauge", samples: [{ value: input.connections }] },
    { name: "conflux_nats_connected", help: "1 if this instance holds an open NATS connection.", type: "gauge", samples: [{ value: input.natsConnected ? 1 : 0 }] },
  ];
}
