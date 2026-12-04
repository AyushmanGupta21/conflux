import { inArray, sql } from "drizzle-orm";
import { runChangesetFiles, type Database } from "@conflux/db";
import { CHANGESET_RETENTION_DAYS } from "../agents/changesets";

/**
 * Cross-tenant retention sweep (runs in the API process next to the outbox publisher, on the
 * worker connection: role `conflux_worker`, granted only what this needs — migration 0009).
 *
 * Each pass, in small batches:
 * - changesets whose work item has been done/cancelled for longer than the retention window
 *   are marked expired and their file contents dropped (the metadata row stays) — the same
 *   rule as `purgeExpiredChangesets`, which keeps running on reads and uploads too;
 * - published outbox rows older than `outboxRetentionDays` are deleted (realtime replay
 *   comes from `project_events`, never from the outbox);
 * - expired idempotency keys are deleted (an expired key may be reused anyway).
 *
 * Changeset and outbox batches lock with SKIP LOCKED, so several API instances sweeping at
 * once never block each other or a request-time purge (a racing key delete just finds the
 * row gone). A pass that hits its batch limit runs again soon; otherwise
 * the sweeper idles until the next interval.
 */
export interface RetentionSweeperOptions {
  /** Worker connection (role `conflux_worker`). */
  db: Database;
  intervalMs?: number;
  batchSize?: number;
  outboxRetentionDays?: number;
  log?: (level: "info" | "warn", message: string, extra?: Record<string, unknown>) => void;
}

export interface SweepResult {
  changesetsExpired: number;
  changesetFilesPurged: number;
  outboxDeleted: number;
  idempotencyKeysDeleted: number;
}

export const OUTBOX_RETENTION_DAYS = 7;

export class RetentionSweeper {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<SweepResult> | null = null;
  private stopped = true;

  public constructor(private readonly options: RetentionSweeperOptions) {}

  public start(): void {
    this.stopped = false;
    const loop = async (): Promise<void> => {
      if (this.stopped) return;
      let full = false;
      try {
        const result = await this.sweep();
        full = Object.values(result).some((n) => n >= this.batch);
      } catch (error) {
        this.options.log?.("warn", "retention sweep failed", { error: error instanceof Error ? error.message : String(error) });
      }
      if (this.stopped) return;
      this.timer = setTimeout(() => void loop(), full ? 1_000 : (this.options.intervalMs ?? 10 * 60_000));
      this.timer.unref();
    };
    // First pass shortly after start, off the start-up path.
    this.timer = setTimeout(() => void loop(), 30_000);
    this.timer.unref();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running?.catch(() => undefined);
  }

  private get batch(): number {
    return this.options.batchSize ?? 500;
  }

  /** One bounded pass over every tenant. */
  public sweep(): Promise<SweepResult> {
    if (!this.running) {
      this.running = this.doSweep().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async doSweep(): Promise<SweepResult> {
    const { db } = this.options;
    const batch = this.batch;

    const changesets = await db.transaction(async (tx) => {
      const marked = await tx.execute<{ id: string }>(sql`
        WITH due AS (
          SELECT c.id, coalesce(w.completed_at, w.updated_at) + make_interval(days => ${CHANGESET_RETENTION_DAYS}) AS expires_at
          FROM run_changesets c
          JOIN tasks w ON w.id = coalesce(c.work_task_id, c.task_id)
          WHERE c.expires_at IS NULL AND w.status IN ('done', 'cancelled')
            AND coalesce(w.completed_at, w.updated_at) + make_interval(days => ${CHANGESET_RETENTION_DAYS}) <= now()
          ORDER BY c.created_at
          LIMIT ${batch}
          FOR UPDATE OF c SKIP LOCKED
        )
        UPDATE run_changesets c SET expires_at = due.expires_at FROM due WHERE c.id = due.id
        RETURNING c.id`);
      const ids = marked.rows.map((r) => r.id);
      if (ids.length === 0) return { expired: 0, purged: 0 };
      // A separate statement, so the purge policy sees the rows just marked expired.
      const purged = await tx.delete(runChangesetFiles).where(inArray(runChangesetFiles.changesetId, ids)).returning({ id: runChangesetFiles.changesetId });
      return { expired: ids.length, purged: purged.length };
    });

    const outbox = await db.execute(sql`
      DELETE FROM outbox WHERE id IN (
        SELECT id FROM outbox
        WHERE published_at IS NOT NULL
          AND published_at < now() - make_interval(days => ${this.options.outboxRetentionDays ?? OUTBOX_RETENTION_DAYS})
        ORDER BY published_at
        LIMIT ${batch}
        FOR UPDATE SKIP LOCKED
      )`);

    const keys = await db.execute(sql`
      DELETE FROM idempotency_keys WHERE (actor_id, key) IN (
        SELECT actor_id, key FROM idempotency_keys
        WHERE expires_at <= now()
        ORDER BY expires_at
        LIMIT ${batch}
      )`);

    const result: SweepResult = {
      changesetsExpired: changesets.expired,
      changesetFilesPurged: changesets.purged,
      outboxDeleted: outbox.rowCount ?? 0,
      idempotencyKeysDeleted: keys.rowCount ?? 0,
    };
    if (Object.values(result).some((n) => n > 0)) this.options.log?.("info", "retention sweep", { ...result });
    return result;
  }
}
