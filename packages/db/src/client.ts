import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

export type Database = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

export interface DbHandle {
  pool: pg.Pool;
  db: Database;
  close: () => Promise<void>;
}

export interface CreateDbOptions {
  max?: number;
  /**
   * Client-side read timeout per query (ms). 0 disables. Default 15 s: comfortably above any
   * real query, and below the desktop's 30 s request limit so the server answers (with an
   * error) before the client gives up.
   */
  queryTimeoutMs?: number;
  /** How long a request may wait for a pooled connection (ms). Default 10 s. */
  connectionTimeoutMs?: number;
}

const READ_TIMEOUT_MESSAGE = "Query read timeout";

export function createDb(connectionString: string, options: CreateDbOptions = {}): DbHandle {
  const queryTimeoutMs = options.queryTimeoutMs ?? 15_000;
  const pool = new pg.Pool({
    connectionString,
    max: options.max ?? 10,
    idleTimeoutMillis: 30_000,
    // Never queue forever for a connection: fail the request so the caller can retry.
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 10_000,
    keepAlive: true,
    ...(queryTimeoutMs > 0 ? { query_timeout: queryTimeoutMs } : {}),
  });
  // A broken idle client must not crash the process; the pool replaces it.
  pool.on("error", () => undefined);
  // pg's read timeout rejects the query but leaves an already-sent query occupying the
  // connection, which still looks healthy — drizzle would release it straight back into the
  // pool and every later request on it would hang. Seen when a paused network path (e.g. a
  // starved Docker VM) swallowed responses. Destroy the socket instead: the client becomes
  // unqueryable, so the pool discards it on release and opens a fresh one.
  pool.on("connect", (client) => {
    // pg-pool only listens for errors on idle clients. A checked-out client whose socket
    // dies (including the destroy below) emits "error" too; the in-flight query already
    // rejects with it, so the event itself must not become an uncaught exception.
    client.on("error", () => undefined);
    const query = client.query.bind(client) as (...args: unknown[]) => unknown;
    (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
      const result = query(...args);
      if (result && typeof (result as Promise<unknown>).catch === "function") {
        (result as Promise<unknown>).catch((error: unknown) => {
          if (error instanceof Error && error.message === READ_TIMEOUT_MESSAGE) {
            (client as unknown as { connection?: { stream?: { destroy: () => void } } }).connection?.stream?.destroy();
          }
        });
      }
      return result;
    };
  });
  const db = drizzle(pool, { schema });
  return { pool, db, close: () => pool.end() };
}

export interface TenantScope {
  /** Organisations the caller is an active member of. Empty = no tenant rows visible. */
  orgIds: readonly string[];
  /** Authenticated user (lets RLS show the user's own membership rows). */
  userId?: string | undefined;
  /** e.g. "repeatable read" for consistent snapshots (database.md #38). */
  isolationLevel?: "read committed" | "repeatable read" | "serializable" | undefined;
}

const SAFE_ID = /^[A-Za-z0-9_]+$/;

/**
 * Runs `fn` in a transaction scoped to `scope` (database.md #83, techstack.md #59).
 * The settings are transaction-local, so a pooled connection never carries another
 * request's tenant scope. Ids are validated so the scope cannot smuggle SQL or commas.
 */
export async function withTenantTx<T>(db: Database, scope: TenantScope, fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (const id of scope.orgIds) {
    if (!SAFE_ID.test(id)) throw new Error("Invalid organization id in tenant scope");
  }
  if (scope.userId !== undefined && !SAFE_ID.test(scope.userId)) throw new Error("Invalid user id in tenant scope");
  const config = scope.isolationLevel ? { isolationLevel: scope.isolationLevel } : undefined;
  return db.transaction(async (tx) => {
    await tx.execute(sqlSetConfig("app.org_ids", scope.orgIds.join(",")));
    await tx.execute(sqlSetConfig("app.user_id", scope.userId ?? ""));
    return fn(tx);
  }, config);
}

function sqlSetConfig(name: string, value: string) {
  return sql`SELECT set_config(${name}, ${value}, true)`;
}

/** Cheap liveness probe for /readyz. */
export async function pingDb(pool: pg.Pool): Promise<void> {
  await pool.query("SELECT 1");
}
