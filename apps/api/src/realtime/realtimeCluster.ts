import { randomBytes } from "node:crypto";
import type { NatsConnection, Subscription } from "nats";
import { z } from "zod";

/**
 * Cross-instance fan-out for the ephemeral realtime traffic (live document edits and
 * presence) when more than one API instance serves the same projects.
 *
 * Durable domain events already reach every instance through the outbox → JetStream →
 * `startEventConsumer` path. Document updates and presence are different: they are not
 * domain events (presence is never stored; a document update is stored by the instance that
 * accepted it, in `collab_document_updates`), so they travel on plain core-NATS subjects
 * outside the event stream (`conflux.rt.>`, never captured by `CONFLUX_EVENTS`).
 *
 * Rules:
 * - Only the instance that accepted an update checks authorization (join rights,
 *   `agentEditRefusal`) and persists it; it then delivers to its own joined sockets and
 *   publishes here. Other instances apply the already-durable update to their in-memory
 *   copy (if loaded) and forward it to their joined sockets — they never write it again.
 * - Every message carries the publishing instance's id; an instance ignores its own
 *   messages, so the sender's socket never gets its update echoed back.
 * - NATS being down never blocks local delivery: publishing failures are logged and the
 *   affected documents are announced for a reload from Postgres once NATS is back.
 * - NATS is an internal bus, but messages are still schema-checked before use.
 */
export const CLUSTER_SUBJECTS = "conflux.rt.>";
const DOC_SUBJECT = "conflux.rt.doc";
const PRESENCE_SUBJECT = "conflux.rt.presence";

const docId = z.string().regex(/^doc_[0-9A-Z]{26}$/);
const projectId = z.string().regex(/^proj_[0-9A-Z]{26}$/);
const instanceId = z.string().regex(/^[0-9a-f]{12}$/);

const docMessage = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("update"),
    origin: instanceId,
    document_id: docId,
    project_id: projectId,
    update: z.string().max(1_500_000).regex(/^[A-Za-z0-9+/]*={0,2}$/),
    agent: z.object({ agent_id: z.string().regex(/^agt_[0-9A-Z]{26}$/), user_id: z.string().max(64) }).optional(),
  }),
  // "Reload this document from Postgres": the update was too large for NATS, or the origin
  // could not publish while NATS was unreachable.
  z.object({ kind: z.literal("resync"), origin: instanceId, document_id: docId, project_id: projectId }),
]);
export type ClusterDocMessage = z.infer<typeof docMessage>;

const presenceMessage = z.object({
  origin: instanceId,
  kind: z.enum(["update", "left", "snapshot", "hello"]),
  project_id: projectId.optional(),
  member: z.record(z.unknown()).optional(),
  members: z.array(z.record(z.unknown())).max(5_000).optional(),
  connection_id: z.string().max(128).optional(),
  user_id: z.string().max(64).optional(),
});
export type ClusterPresenceMessage = z.infer<typeof presenceMessage>;

type Log = (level: "info" | "warn" | "error", message: string, extra?: Record<string, unknown>) => void;

export interface ClusterHandlers {
  doc?: (message: ClusterDocMessage) => void | Promise<void>;
  presence?: (message: ClusterPresenceMessage) => void | Promise<void>;
  /** NATS came back after an outage: anything sent meanwhile may have been missed. */
  reconnect?: () => void | Promise<void>;
}

/** Headroom for the JSON envelope around a base64 update. */
const ENVELOPE_BYTES = 1_024;
const DEFAULT_MAX_PAYLOAD = 1024 * 1024;

export class RealtimeCluster {
  /** This instance's id (also prefixes its connection ids so they are unique cluster-wide). */
  public readonly instanceId = randomBytes(6).toString("hex");
  private readonly handlers: ClusterHandlers[] = [];
  private sub: Subscription | null = null;
  private started = false;
  private stopped = false;
  /** Documents whose updates could not be published; announced for reload on reconnect. */
  private readonly unsent = new Map<string, string>();
  private lastFailureLog = 0;

  public constructor(
    private nc: NatsConnection | null,
    private readonly log?: Log,
  ) {}

  /**
   * Hands over a connection made after start-up (NATS was unreachable then). Everything this
   * instance published meanwhile was local only, so it is treated like a reconnect.
   */
  public attach(nc: NatsConnection): void {
    if (this.nc === nc) return;
    this.nc = nc;
    if (!this.started) return;
    this.subscribe(nc);
    void this.resumed();
  }

  /** True when this instance can reach the other instances right now. */
  public get connected(): boolean {
    return !!this.nc && !this.nc.isClosed();
  }

  public on(handlers: ClusterHandlers): void {
    this.handlers.push(handlers);
  }

  public start(): void {
    this.started = true;
    if (this.nc && !this.sub) this.subscribe(this.nc);
  }

  private subscribe(nc: NatsConnection): void {
    this.sub = nc.subscribe(CLUSTER_SUBJECTS);
    void (async () => {
      for await (const msg of this.sub!) {
        await this.receive(msg.subject, msg.data);
      }
    })().catch((error: unknown) => this.log?.("warn", "realtime cluster subscription ended", { error: errorText(error) }));
    void (async () => {
      for await (const status of nc.status()) {
        if (this.stopped) return;
        if (status.type === "disconnect") this.log?.("warn", "realtime cluster: NATS disconnected; live edits stay local until it is back");
        if (status.type === "reconnect") {
          this.log?.("info", "realtime cluster: NATS reconnected; resynchronising");
          await this.resumed();
        }
      }
    })().catch(() => undefined);
  }

  private async resumed(): Promise<void> {
    this.flushUnsent();
    for (const h of this.handlers) await safely(() => h.reconnect?.(), this.log);
  }

  public stop(): void {
    this.stopped = true;
    this.sub?.unsubscribe();
    this.sub = null;
  }

  /** A durable, authorized update for the other instances' joined sockets. */
  public publishDocUpdate(message: Omit<Extract<ClusterDocMessage, { kind: "update" }>, "origin" | "kind">): void {
    const max = this.nc?.info?.max_payload ?? DEFAULT_MAX_PAYLOAD;
    if (message.update.length + ENVELOPE_BYTES > max) {
      // Too large for one NATS message: the others reload it from Postgres instead.
      this.publishDocResync(message.document_id, message.project_id);
      return;
    }
    if (!this.publish(`${DOC_SUBJECT}.${message.project_id}`, { kind: "update", origin: this.instanceId, ...message })) {
      this.unsent.set(message.document_id, message.project_id);
    }
  }

  public publishDocResync(documentId: string, project: string): void {
    if (!this.publish(`${DOC_SUBJECT}.${project}`, { kind: "resync", origin: this.instanceId, document_id: documentId, project_id: project })) {
      this.unsent.set(documentId, project);
    }
  }

  public publishPresence(message: Omit<ClusterPresenceMessage, "origin">): void {
    const subject = message.project_id ? `${PRESENCE_SUBJECT}.${message.project_id}` : `${PRESENCE_SUBJECT}.all`;
    this.publish(subject, { origin: this.instanceId, ...message });
  }

  // ---------------------------------------------------------------------------

  private publish(subject: string, payload: Record<string, unknown>): boolean {
    if (!this.nc) return false;
    try {
      // While NATS reconnects the client buffers publishes; a closed connection throws.
      this.nc.publish(subject, new TextEncoder().encode(JSON.stringify(payload)));
      return true;
    } catch (error) {
      const now = Date.now();
      if (now - this.lastFailureLog > 10_000) {
        this.lastFailureLog = now;
        this.log?.("warn", "realtime cluster publish failed; delivering locally only", { error: errorText(error), subject });
      }
      return false;
    }
  }

  private flushUnsent(): void {
    const pending = [...this.unsent];
    this.unsent.clear();
    for (const [documentId, project] of pending) this.publishDocResync(documentId, project);
  }

  /** Exposed for tests; normally driven by the subscription. */
  public async receive(subject: string, data: Uint8Array): Promise<void> {
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder().decode(data));
    } catch {
      this.log?.("warn", "realtime cluster: malformed message dropped", { subject });
      return;
    }
    if (subject.startsWith(`${DOC_SUBJECT}.`)) {
      const parsed = docMessage.safeParse(raw);
      if (!parsed.success) return this.log?.("warn", "realtime cluster: invalid document message dropped", { subject });
      if (parsed.data.origin === this.instanceId) return;
      for (const h of this.handlers) await safely(() => h.doc?.(parsed.data), this.log);
    } else if (subject.startsWith(`${PRESENCE_SUBJECT}.`)) {
      const parsed = presenceMessage.safeParse(raw);
      if (!parsed.success) return this.log?.("warn", "realtime cluster: invalid presence message dropped", { subject });
      if (parsed.data.origin === this.instanceId) return;
      for (const h of this.handlers) await safely(() => h.presence?.(parsed.data), this.log);
    }
  }
}

async function safely(fn: () => void | Promise<void>, log?: Log): Promise<void> {
  try {
    await fn();
  } catch (error) {
    log?.("error", "realtime cluster handler failed", { error: errorText(error) });
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
