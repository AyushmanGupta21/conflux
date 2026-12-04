import { asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { JetStreamClient, NatsConnection } from "nats";
import { outbox, type Database } from "@conflux/db";

/**
 * Transactional outbox → NATS JetStream (techstack.md #10-#11, plan §6).
 *
 * Events are committed with their mutation; this loop publishes them afterwards with
 * `Nats-Msg-Id = event_id`, so a crash between publish and "mark published" produces a
 * JetStream-deduplicated retry, never a lost or doubled event. Realtime nodes never trust
 * NATS for ordering: they fill gaps from Postgres.
 */
export const EVENT_STREAM = "CONFLUX_EVENTS";
export const EVENT_SUBJECTS = "conflux.events.>";

export async function ensureEventStream(nc: NatsConnection): Promise<void> {
  const jsm = await nc.jetstreamManager();
  try {
    await jsm.streams.info(EVENT_STREAM);
  } catch {
    await jsm.streams.add({
      name: EVENT_STREAM,
      subjects: [EVENT_SUBJECTS],
      max_age: 7 * 24 * 60 * 60 * 1_000_000_000, // nanoseconds: replay comes from Postgres anyway
      duplicate_window: 10 * 60 * 1_000_000_000,
    });
  }
}

export interface OutboxPublisherOptions {
  /** Worker connection (role conflux_worker in production; RLS policy grants outbox access). */
  db: Database;
  js: Pick<JetStreamClient, "publish">;
  batchSize?: number;
  intervalMs?: number;
  log?: (level: "warn" | "error", message: string) => void;
}

export class OutboxPublisher {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<number> | null = null;
  private stopped = false;

  public constructor(private readonly options: OutboxPublisherOptions) {}

  public start(): void {
    this.stopped = false;
    const loop = async (): Promise<void> => {
      if (this.stopped) return;
      let published = 0;
      try {
        published = await this.publishBatch();
      } catch (error) {
        this.options.log?.("warn", `outbox publish failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (this.stopped) return;
      // Drain quickly while there is backlog; otherwise poll gently.
      this.timer = setTimeout(() => void loop(), published > 0 ? 0 : (this.options.intervalMs ?? 150));
    };
    void loop();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running?.catch(() => 0);
  }

  /** Publishes one batch in commit order; returns how many rows were published. */
  public publishBatch(): Promise<number> {
    if (!this.running) {
      this.running = this.doBatch().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async doBatch(): Promise<number> {
    const { db, js } = this.options;
    const rows = await db
      .select()
      .from(outbox)
      .where(sql`${outbox.publishedAt} IS NULL AND ${outbox.nextAttemptAt} <= now()`)
      .orderBy(asc(outbox.id))
      .limit(this.options.batchSize ?? 200);
    if (rows.length === 0) return 0;

    const done: number[] = [];
    for (const row of rows) {
      try {
        await js.publish(row.subject, new TextEncoder().encode(JSON.stringify(row.payload)), { msgID: row.eventId });
        done.push(row.id);
      } catch (error) {
        const attempts = row.attempts + 1;
        await db
          .update(outbox)
          .set({
            attempts,
            lastError: error instanceof Error ? error.message.slice(0, 500) : String(error),
            nextAttemptAt: sql`now() + make_interval(secs => ${Math.min(60, 2 ** Math.min(attempts, 6))})`,
          })
          .where(eq(outbox.id, row.id));
        break; // keep per-project order: retry this row before later ones
      }
    }
    if (done.length > 0) {
      await db.update(outbox).set({ publishedAt: sql`now()` }).where(sql`${inArray(outbox.id, done)} AND ${isNull(outbox.publishedAt)}`);
    }
    return done.length;
  }
}
