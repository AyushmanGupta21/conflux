import { sql } from "drizzle-orm";
import { newId, type ActorType, type projectEvents, type Tx } from "@conflux/db";
import { ApiError } from "../errors";

/**
 * Durable project event store (database.md #17-#21, techstack.md #9-#11, plan §3).
 *
 * Appending an event runs inside the caller's mutation transaction:
 *   1. allocate the next per-project sequence (row lock on `projects` serialises
 *      writers, so sequences are contiguous and commit order equals sequence order),
 *   2. insert the immutable `project_events` row,
 *   3. insert the `outbox` row the publisher fans out to NATS,
 *   4. insert the human-readable `activity_items` row.
 * Either everything commits with the canonical change, or nothing does.
 *
 * The row lock taken in step 1 is held until commit and serialises every event writer of the
 * project, so what limits a project's write throughput is how long a transaction runs *after*
 * taking it (docs/ops/load-test.md). Request transactions therefore defer their events:
 * `withDeferredEvents` (used by `withTenant`) collects them and writes them all in one
 * statement per project as the last thing before commit, so the lock is held for one round
 * trip plus the commit, whatever else the handler does. The events, their order within the
 * transaction, the rows written and the RLS checks are the same as appending them in place.
 */
export interface Actor {
  type: ActorType;
  id: string;
}

export interface AppendEventInput {
  organizationId: string;
  projectId: string;
  type: string;
  actor: Actor;
  payload: Record<string, unknown>;
  causationId?: string | null | undefined;
  correlationId?: string | null | undefined;
  activity: {
    resourceType: string;
    resourceId: string;
    summary: string;
    taskId?: string | null | undefined;
    metadata?: Record<string, unknown> | undefined;
  };
}

export interface AppendedEvent {
  eventId: string;
  sequence: number;
  createdAt: Date;
}

export const EVENT_SCHEMA_VERSION = 1;

export function eventSubject(organizationId: string, projectId: string, type: string): string {
  return `conflux.events.${organizationId}.${projectId}.${type}`;
}

interface PendingEvent {
  input: AppendEventInput;
  eventId: string;
  activityId: string;
  createdAt: Date;
}

/** Events queued by transactions running under `withDeferredEvents`, in append order. */
const deferred = new WeakMap<Tx, PendingEvent[]>();

/**
 * Runs `fn` with this transaction's events deferred: `queueEvent` collects them and they are
 * written (sequence allocated) after `fn` returns, right before the caller commits. If `fn`
 * throws, nothing is written and the transaction rolls back as usual.
 */
export async function withDeferredEvents<T>(tx: Tx, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (deferred.has(tx)) return fn(tx);
  deferred.set(tx, []);
  try {
    const result = await fn(tx);
    await flushEvents(tx);
    return result;
  } finally {
    deferred.delete(tx);
  }
}

function pendingEvent(input: AppendEventInput): PendingEvent {
  return { input, eventId: newId("event"), activityId: newId("activity"), createdAt: new Date() };
}

/**
 * Records an event whose sequence the caller does not need. Inside `withDeferredEvents` it is
 * written just before commit; otherwise it is written now.
 */
export async function queueEvent(tx: Tx, input: AppendEventInput): Promise<void> {
  const queue = deferred.get(tx);
  if (queue) {
    queue.push(pendingEvent(input));
    return;
  }
  await writeEvents(tx, [pendingEvent(input)]);
}

/**
 * Appends an event now and returns its sequence (for responses that report it). Events queued
 * earlier in the transaction are written first, in the same statement, so they keep their
 * order. Takes the project's sequence lock at this point: prefer `queueEvent`.
 */
export async function appendEvent(tx: Tx, input: AppendEventInput): Promise<AppendedEvent> {
  const queue = deferred.get(tx) ?? [];
  const event = pendingEvent(input);
  const batch = [...queue.splice(0), event];
  const sequences = await writeEvents(tx, batch);
  return { eventId: event.eventId, sequence: sequences.get(event)!, createdAt: event.createdAt };
}

/** Writes this transaction's deferred events now (also done automatically before commit). */
export async function flushEvents(tx: Tx): Promise<void> {
  const queue = deferred.get(tx);
  if (!queue || queue.length === 0) return;
  await writeEvents(tx, queue.splice(0));
}

/**
 * Writes `events` (in order) with one statement per project: allocate `n` sequences with one
 * counter update, then insert the event, outbox and activity rows. Projects are written in id
 * order so two transactions touching the same projects lock them in the same order.
 */
async function writeEvents(tx: Tx, events: PendingEvent[]): Promise<Map<PendingEvent, number>> {
  const byProject = new Map<string, PendingEvent[]>();
  for (const e of events) byProject.set(e.input.projectId, [...(byProject.get(e.input.projectId) ?? []), e]);
  const sequences = new Map<PendingEvent, number>();
  for (const projectId of [...byProject.keys()].sort()) {
    const list = byProject.get(projectId)!;
    const rows = list.map((e, i) => {
      const at = e.createdAt.toISOString();
      const { input } = e;
      return {
        ord: i + 1,
        event_id: e.eventId,
        organization_id: input.organizationId,
        event_type: input.type,
        actor_type: input.actor.type,
        actor_id: input.actor.id,
        causation_id: input.causationId ?? null,
        correlation_id: input.correlationId ?? null,
        payload: input.payload,
        subject: eventSubject(input.organizationId, projectId, input.type),
        // The wire event; its `sequence` is set from the allocated one in SQL.
        message: {
          event_id: e.eventId,
          project_id: projectId,
          organization_id: input.organizationId,
          sequence: 0,
          event_type: input.type,
          schema_version: EVENT_SCHEMA_VERSION,
          actor: { type: input.actor.type, id: input.actor.id },
          causation_id: input.causationId ?? null,
          correlation_id: input.correlationId ?? null,
          payload: input.payload,
          created_at: at,
        },
        activity_id: e.activityId,
        resource_type: input.activity.resourceType,
        resource_id: input.activity.resourceId,
        task_id: input.activity.taskId ?? null,
        summary: input.activity.summary,
        metadata: input.activity.metadata ?? {},
        created_at: at,
      };
    });
    const n = rows.length;
    // One statement (one round trip): the counter update takes the project's row lock, held
    // until commit; the inserts run under the same RLS policies as separate statements would.
    const result = await tx.execute<{ base: string }>(sql`
      WITH seq AS (
        UPDATE projects SET event_sequence = event_sequence + ${n}::bigint WHERE id = ${projectId} RETURNING event_sequence - ${n}::bigint AS base
      ), input AS (
        SELECT x.*, seq.base + x.ord AS sequence
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(
          ord int, event_id text, organization_id text, event_type text, actor_type text, actor_id text,
          causation_id text, correlation_id text, payload jsonb, subject text, message jsonb,
          activity_id text, resource_type text, resource_id text, task_id text, summary text, metadata jsonb,
          created_at timestamptz
        ) CROSS JOIN seq
      ), ev AS (
        INSERT INTO project_events
          (project_id, sequence, event_id, organization_id, event_type, schema_version, actor_type, actor_id,
           causation_id, correlation_id, payload, created_at)
        SELECT ${projectId}, sequence, event_id, organization_id, event_type, ${EVENT_SCHEMA_VERSION}, actor_type, actor_id,
               causation_id, correlation_id, payload, created_at
        FROM input ORDER BY ord
        RETURNING sequence
      ), ob AS (
        INSERT INTO outbox (event_id, organization_id, project_id, sequence, subject, payload, created_at)
        SELECT event_id, organization_id, ${projectId}, sequence, subject, jsonb_set(message, '{sequence}', to_jsonb(sequence)), created_at
        FROM input ORDER BY ord
        RETURNING id
      ), act AS (
        INSERT INTO activity_items
          (id, organization_id, project_id, event_id, sequence, actor_type, actor_id, type, resource_type, resource_id,
           task_id, summary, metadata, created_at)
        SELECT activity_id, organization_id, ${projectId}, event_id, sequence, actor_type, actor_id, event_type, resource_type, resource_id,
               task_id, summary, metadata, created_at
        FROM input ORDER BY ord
        RETURNING id
      )
      SELECT base::text AS base FROM seq`);
    const row = result.rows[0];
    if (!row) throw new ApiError("NOT_FOUND");
    const base = Number(row.base);
    list.forEach((e, i) => sequences.set(e, base + i + 1));
  }
  return sequences;
}


/** Wire shape of an event (collaboration.md #343), shared by REST replay and realtime. */
export function toEventDto(row: typeof projectEvents.$inferSelect) {
  return {
    event_id: row.eventId,
    project_id: row.projectId,
    sequence: row.sequence,
    event_type: row.eventType,
    schema_version: row.schemaVersion,
    actor: { type: row.actorType, id: row.actorId },
    causation_id: row.causationId,
    correlation_id: row.correlationId,
    payload: row.payload,
    created_at: row.createdAt.toISOString(),
  };
}
