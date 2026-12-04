import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { z } from "zod";
import { memberships, projectEvents, type Database } from "@conflux/db";
import { requireProjectAccess, withTenant, type Tenant } from "../authz/access";
import type { SessionService } from "../auth/sessionService";
import type { TokenSigner } from "../auth/tokens";
import { toEventDto } from "../events/eventStore";
import { canInProject, type Role } from "@conflux/permissions";
import { agents as agentsTable, claims as claimsTable, collabDocuments } from "@conflux/db";
import type { CollabService } from "../collab/collabService";
import { randomBytes } from "node:crypto";
import type { ClusterDocMessage, RealtimeCluster } from "./realtimeCluster";

/**
 * Realtime gateway (TASK-COLLAB-001..007, api.md #29-#32, collaboration.md #84-#127).
 *
 * One socket per desktop (owned by the main process). Frames are JSON:
 *   client: hello · subscribe · unsubscribe · sync.resume · ping · presence.update ·
 *           doc.join · doc.update (optionally `agent_id`) · doc.leave
 *   server: auth.ok · error · subscribe.ok · event · event.batch · sync.snapshot_required ·
 *           subscription.revoked · pong · presence · presence.update · presence.left
 *
 * Guarantees: authentication before anything else (token in a message, never the URL);
 * membership checked on subscribe and re-checked when membership events arrive; events
 * delivered per project in strictly increasing sequence with gaps filled from Postgres
 * (NATS order is not trusted); slow consumers are disconnected and replay instead.
 */
export const PROTOCOL_VERSION = 1;
export const HELLO_TIMEOUT_MS = 5_000;
export const HEARTBEAT_INTERVAL_MS = 15_000;
export const REPLAY_MAX_EVENTS = 5_000;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const MAX_FRAME_BYTES = 256 * 1024;

export const CLOSE = { AUTH: 4401, FORBIDDEN: 4403, PROTOCOL: 4426, OVERLOADED: 4429, HELLO_TIMEOUT: 4408 } as const;

const projectChannel = z.string().regex(/^project:proj_[0-9A-Z]{26}$/);
const documentId = z.string().regex(/^doc_[0-9A-Z]{26}$/);
const base64 = z.string().max(1_500_000).regex(/^[A-Za-z0-9+/]*={0,2}$/);
/** Project-relative path only; never an absolute local path (security.md #73). */
const presencePath = z
  .string()
  .max(500)
  .refine((p) => !/^([a-zA-Z]:[\\/]|[\\/])/.test(p) && !p.split(/[\\/]/).includes(".."), "must be project-relative");
/** Most agents one device reports at once (docs/plans/multi-device-agents.md). */
export const MAX_PRESENCE_AGENTS = 16;
/** Longest device label (docs/plans/website-parity.md, G2). */
export const MAX_DEVICE_LABEL = 32;
/**
 * The person's own label for their device ("Desktop · Bengaluru"), opt-in and typed by them:
 * plain text only (no control or invisible formatting characters), never derived from the
 * hostname, an address or a location. Shared with the project's members like the rest of presence.
 */
export const deviceLabelSchema = z
  .string()
  .min(1)
  .max(MAX_DEVICE_LABEL)
  .refine((s) => !/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(s), "must be plain text")
  .refine((s) => s.trim() === s, "must be trimmed");
/**
 * What one of the sender's agents is doing right now (ephemeral, never stored). The entry
 * is keyed to the sender's connection, so it can only describe the sender's own agents.
 */
const presenceAgent = z
  .object({
    agent_id: z.string().regex(/^agt_[0-9A-Z]{26}$/),
    current_file: presencePath.nullable().optional(),
    current_tool: z.string().max(64).regex(/^[A-Za-z0-9_.:-]+$/).nullable().optional(),
  })
  .strict();
const clientMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    protocol_version: z.number().int(),
    client_version: z.string().max(40).optional(),
    device_id: z.string().max(128).optional(),
    access_token: z.string().min(20).max(4096),
  }),
  z.object({ type: z.literal("auth.refresh"), access_token: z.string().min(20).max(4096) }),
  z.object({ type: z.literal("subscribe"), channel: projectChannel }),
  z.object({ type: z.literal("unsubscribe"), channel: projectChannel }),
  z.object({ type: z.literal("sync.resume"), project_id: z.string().regex(/^proj_[0-9A-Z]{26}$/), after_sequence: z.number().int().min(0) }),
  z.object({ type: z.literal("ping") }),
  // Collaborative editing (TASK-COLLAB-008): Yjs state-vector sync + incremental updates.
  z.object({ type: z.literal("doc.join"), document_id: documentId, state_vector: base64.optional() }),
  // `agent_id`: one of the sender's agents made this change (live agent edits, multi-device
  // slice 5). Accepted only while that agent holds an active claim on the document's file.
  z.object({
    type: z.literal("doc.update"),
    document_id: documentId,
    update: base64,
    update_id: z.string().max(64).optional(),
    agent_id: z.string().regex(/^agt_[0-9A-Z]{26}$/).optional(),
  }),
  z.object({ type: z.literal("doc.leave"), document_id: documentId }),
  z.object({
    type: z.literal("presence.update"),
    project_id: z.string().regex(/^proj_[0-9A-Z]{26}$/),
    status: z.enum(["active", "idle", "away"]),
    active_file: presencePath.nullable().optional(),
    cursor: z.object({ line: z.number().int().min(0), column: z.number().int().min(0) }).nullable().optional(),
    selection: z
      .object({ start_line: z.number().int().min(0), start_column: z.number().int().min(0), end_line: z.number().int().min(0), end_column: z.number().int().min(0) })
      .nullable()
      .optional(),
    /** The sender's own device label (G2); null removes it, absent leaves it as it is. */
    device_label: deviceLabelSchema.nullable().optional(),
    /** The sender's agents and the file/tool each is on; replaces the previous list. */
    agents: z
      .array(presenceAgent)
      .max(MAX_PRESENCE_AGENTS)
      .refine((list) => new Set(list.map((a) => a.agent_id)).size === list.length, "agent ids must be unique")
      .optional(),
  }),
]);
export type ClientMessage = z.infer<typeof clientMessage>;

export interface EventMessage {
  event_id: string;
  project_id: string;
  sequence: number;
  event_type: string;
  schema_version: number;
  actor: { type: string; id: string };
  causation_id: string | null;
  correlation_id: string | null;
  payload: Record<string, unknown>;
  created_at: string;
}

interface Subscription {
  projectId: string;
  organizationId: string;
  role: Role;
  /** Highest sequence delivered to this socket (live stream gate). */
  delivered: number;
  /** Live delivery starts only after the client resumed (sync.resume). */
  resumed: boolean;
  filling: Promise<void> | null;
}

export interface Connection {
  id: string;
  socket: WebSocket;
  userId: string | null;
  sessionId: string | null;
  deviceId: string | null;
  tenant: Tenant | null;
  subscriptions: Map<string, Subscription>;
  /** Joined collaborative documents → whether this connection may edit them. */
  docs: Map<string, { projectId: string; canWrite: boolean }>;
  lastSeen: number;
}

export interface PresenceHub {
  join(conn: Connection, projectId: string): void;
  update(conn: Connection, message: Extract<ClientMessage, { type: "presence.update" }>): void;
  leave(conn: Connection, projectId: string): void;
  leaveAll(conn: Connection): void;
}

export interface RealtimeDeps {
  db: Database;
  tokens: TokenSigner;
  sessions: Pick<SessionService, "isActive">;
  /** Browser origins allowed to connect; desktop main-process sockets send none. */
  allowedOrigins: string[];
  presence?: PresenceHub;
  collab?: CollabService;
  /**
   * Fan-out of live document edits (and presence, via the hub) to the other API instances.
   * Absent on a single instance; when NATS is down, delivery stays local.
   */
  cluster?: RealtimeCluster;
  log?: (level: "info" | "warn" | "error", message: string, extra?: Record<string, unknown>) => void;
}

let connSeq = 0;

export class RealtimeGateway {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  private readonly connections = new Set<Connection>();
  /** projectId → connections subscribed to it. */
  private readonly byProject = new Map<string, Set<Connection>>();
  private heartbeat: NodeJS.Timeout | null = null;
  private presence: PresenceHub | undefined;
  /** Unique across instances, so connection ids (seen by clients in presence) never collide. */
  private readonly instanceId: string;

  public constructor(private readonly deps: RealtimeDeps) {
    this.presence = deps.presence;
    this.instanceId = deps.cluster?.instanceId ?? randomBytes(6).toString("hex");
    deps.cluster?.on({
      doc: (message) => this.onClusterDoc(message),
      reconnect: () => this.resyncJoinedDocuments(),
    });
  }

  public setPresence(hub: PresenceHub): void {
    this.presence = hub;
  }

  /** Attach to an HTTP server: only `/realtime` upgrades are accepted. */
  public attach(server: Server): void {
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== "/realtime") {
        socket.destroy();
        return;
      }
      const origin = req.headers.origin;
      if (origin && !this.deps.allowedOrigins.includes(origin)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      if (url.searchParams.has("token") || url.searchParams.has("access_token")) {
        // Tokens never travel in URLs (security.md #226-#227).
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws));
    });
    this.heartbeat = setInterval(() => this.sweep(), HEARTBEAT_INTERVAL_MS);
    this.heartbeat.unref();
  }

  public async close(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const conn of this.connections) conn.socket.close(1001, "server shutting down");
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  public connectionCount(): number {
    return this.connections.size;
  }

  /** Called by the NATS consumer for every published event (any order, possible duplicates). */
  public async dispatch(event: EventMessage): Promise<void> {
    const subscribers = this.byProject.get(event.project_id);
    if (!subscribers) return;
    for (const conn of [...subscribers]) {
      const sub = conn.subscriptions.get(event.project_id);
      if (!sub || !sub.resumed) continue;
      await this.deliver(conn, sub, event);
    }
  }

  /** Closes every socket of a revoked session (Redis `cfx:session-revoked`). */
  public revokeSession(sessionId: string): void {
    for (const conn of this.connections) {
      if (conn.sessionId === sessionId) {
        this.send(conn, { type: "error", code: "AUTH_EXPIRED", message: "Your session ended." });
        conn.socket.close(CLOSE.AUTH, "session revoked");
      }
    }
  }

  // ---------------------------------------------------------------------------

  private accept(socket: WebSocket): void {
    connSeq += 1;
    const conn: Connection = {
      id: `conn_${this.instanceId}_${connSeq}`,
      socket,
      userId: null,
      sessionId: null,
      deviceId: null,
      tenant: null,
      subscriptions: new Map(),
      docs: new Map(),
      lastSeen: Date.now(),
    };
    this.connections.add(conn);
    const helloTimer = setTimeout(() => {
      if (!conn.userId) socket.close(CLOSE.HELLO_TIMEOUT, "hello timeout");
    }, HELLO_TIMEOUT_MS);

    socket.on("message", (data: RawData) => {
      conn.lastSeen = Date.now();
      void this.onMessage(conn, data).catch((error: unknown) => {
        this.deps.log?.("error", "realtime handler failed", { error: error instanceof Error ? error.message : String(error) });
        this.send(conn, { type: "error", code: "SERVER_UNAVAILABLE", message: "The server could not process that message." });
      });
    });
    socket.on("pong", () => {
      conn.lastSeen = Date.now();
    });
    socket.on("close", (code: number) => {
      clearTimeout(helloTimer);
      this.deps.log?.("info", "realtime connection closed", { code, authenticated: conn.userId !== null, session_id: conn.sessionId });
      this.drop(conn);
    });
    socket.on("error", () => socket.terminate());
  }

  private async onMessage(conn: Connection, data: RawData): Promise<void> {
    let parsed: ClientMessage;
    try {
      parsed = clientMessage.parse(JSON.parse(data.toString()));
    } catch {
      this.send(conn, { type: "error", code: "VALIDATION_ERROR", message: "Malformed message." });
      return;
    }

    if (parsed.type === "hello") return this.onHello(conn, parsed);
    if (!conn.userId) {
      conn.socket.close(CLOSE.AUTH, "authenticate first");
      return;
    }
    switch (parsed.type) {
      case "auth.refresh":
        return this.onRefresh(conn, parsed.access_token);
      case "ping":
        this.send(conn, { type: "pong", timestamp: new Date().toISOString() });
        return;
      case "subscribe":
        return this.onSubscribe(conn, parsed.channel.slice("project:".length));
      case "unsubscribe": {
        const projectId = parsed.channel.slice("project:".length);
        this.unsubscribe(conn, projectId);
        return;
      }
      case "sync.resume":
        return this.onResume(conn, parsed.project_id, parsed.after_sequence);
      case "presence.update":
        if (!conn.subscriptions.has(parsed.project_id)) return;
        this.presence?.update(conn, parsed);
        return;
      case "doc.join":
        return this.onDocJoin(conn, parsed.document_id, parsed.state_vector);
      case "doc.update":
        return this.onDocUpdate(conn, parsed.document_id, parsed.update, parsed.update_id, parsed.agent_id);
      case "doc.leave":
        conn.docs.delete(parsed.document_id);
        return;
    }
  }

  // ------------------------------------------------------------- collaborative documents

  private async onDocJoin(conn: Connection, docId: string, stateVector?: string): Promise<void> {
    const collab = this.deps.collab;
    if (!collab) return;
    const tenant = conn.tenant!;
    let canWrite = false;
    let projectId = "";
    try {
      const [meta] = await withTenant(this.deps.db, tenant, (tx) =>
        tx.select({ projectId: collabDocuments.projectId }).from(collabDocuments).where(eq(collabDocuments.id, docId)).limit(1),
      );
      if (!meta) throw new Error("missing");
      projectId = meta.projectId;
      const { role } = await withTenant(this.deps.db, tenant, (tx) => requireProjectAccess(tx, tenant, meta.projectId, "project.read"));
      canWrite = canInProject(role, "task.write");
    } catch {
      this.send(conn, { type: "error", code: "NOT_FOUND", message: "Document not found.", details: { document_id: docId } });
      return;
    }
    const entry = await collab.load({ orgIds: tenant.orgIds, userId: tenant.userId }, docId);
    conn.docs.set(docId, { projectId, canWrite });
    const diff = collab.diffFor(entry, stateVector ? Buffer.from(stateVector, "base64") : null);
    this.send(conn, {
      type: "doc.sync",
      document_id: docId,
      update: Buffer.from(diff.update).toString("base64"),
      state_vector: Buffer.from(diff.stateVector).toString("base64"),
      can_edit: canWrite,
    });
  }

  private async onDocUpdate(conn: Connection, docId: string, update: string, updateId?: string, agentId?: string): Promise<void> {
    const collab = this.deps.collab;
    const joined = conn.docs.get(docId);
    if (!collab || !joined) {
      this.send(conn, { type: "error", code: "NOT_FOUND", message: "Join the document first.", details: { document_id: docId } });
      return;
    }
    if (!joined.canWrite) {
      this.send(conn, { type: "error", code: "FORBIDDEN", message: "You can view this document but not edit it.", details: { document_id: docId } });
      return;
    }
    const bytes = new Uint8Array(Buffer.from(update, "base64"));
    const entry = await collab.load({ orgIds: conn.tenant!.orgIds, userId: conn.userId! }, docId);
    if (agentId) {
      // Attribution is checked like any other claim on the agent: it must be the sender's own
      // agent in this project, holding an active claim on this file. Writing itself needs no
      // more than a human member's edit right (checked above).
      const refusal = await this.agentEditRefusal(conn, joined.projectId, entry.path, agentId);
      if (refusal) {
        this.send(conn, {
          type: "error",
          code: refusal.code,
          message: refusal.message,
          details: { document_id: docId, update_id: updateId ?? null, agent_id: agentId },
        });
        return;
      }
    }
    try {
      const { seq } = await collab.apply(entry, bytes, conn.userId!);
      // Durable before acknowledged and before anyone else sees it.
      this.send(conn, { type: "doc.ack", document_id: docId, update_id: updateId ?? null, seq });
      const agent = agentId ? { agent_id: agentId, user_id: conn.userId! } : undefined;
      this.deliverDocUpdate(docId, update, agent, conn);
      // Other instances apply and forward it; they never persist it again.
      this.deps.cluster?.publishDocUpdate({ document_id: docId, project_id: joined.projectId, update, ...(agent ? { agent } : {}) });
    } catch (error) {
      this.send(conn, {
        type: "error",
        code: "VALIDATION_ERROR",
        message: error instanceof Error ? error.message : "The update was rejected.",
        details: { document_id: docId, update_id: updateId ?? null },
      });
    }
  }

  /** Sends a durable document update to this instance's joined sockets, except the sender's. */
  private deliverDocUpdate(docId: string, update: string, agent: { agent_id: string; user_id: string } | undefined, except?: Connection): void {
    const frame = { type: "doc.update", document_id: docId, update, ...(agent ? { agent } : {}) };
    for (const other of this.connections) {
      if (other !== except && other.docs.has(docId)) this.send(other, frame);
    }
  }

  /**
   * An update accepted (authorized and persisted) by another API instance: apply it to the
   * in-memory copy if this instance has the document loaded, then forward it to the sockets
   * that joined it here. Join rights were checked when each of them joined.
   */
  private async onClusterDoc(message: ClusterDocMessage): Promise<void> {
    const collab = this.deps.collab;
    if (!collab) return;
    if (message.kind === "resync") {
      const gained = await collab.refresh(message.document_id);
      if (gained) this.deliverDocUpdate(message.document_id, Buffer.from(gained).toString("base64"), undefined);
      return;
    }
    await collab.applyRemote(message.document_id, new Uint8Array(Buffer.from(message.update, "base64")));
    this.deliverDocUpdate(message.document_id, message.update, message.agent);
  }

  /**
   * After a NATS outage this instance may have missed other instances' edits: reload every
   * document it holds from Postgres and send what was missing to the sockets that joined it;
   * documents nobody here has open are dropped from memory (they reload on next join).
   */
  public async resyncJoinedDocuments(): Promise<void> {
    const collab = this.deps.collab;
    if (!collab) return;
    for (const docId of collab.loadedIds()) {
      if (!this.isDocumentJoined(docId)) {
        collab.evict(docId);
        continue;
      }
      try {
        const gained = await collab.refresh(docId);
        if (gained) this.deliverDocUpdate(docId, Buffer.from(gained).toString("base64"), undefined);
      } catch (error) {
        this.deps.log?.("warn", "document resync failed", { document_id: docId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  /** Why an update attributed to `agentId` is refused, or null when the agent may make it. */
  private async agentEditRefusal(
    conn: Connection,
    projectId: string,
    path: string,
    agentId: string,
  ): Promise<{ code: "FORBIDDEN" | "CONFLICT"; message: string } | null> {
    const tenant = conn.tenant!;
    const [agent] = await withTenant(this.deps.db, tenant, (tx) =>
      tx
        .select({ id: agentsTable.id })
        .from(agentsTable)
        .where(and(eq(agentsTable.id, agentId), eq(agentsTable.projectId, projectId), eq(agentsTable.ownerUserId, conn.userId!)))
        .limit(1),
    );
    if (!agent) return { code: "FORBIDDEN", message: "That agent is not yours in this project." };
    const [claim] = await withTenant(this.deps.db, tenant, (tx) =>
      tx
        .select({ id: claimsTable.id })
        .from(claimsTable)
        .where(
          and(
            eq(claimsTable.projectId, projectId),
            eq(claimsTable.actorType, "agent"),
            eq(claimsTable.actorId, agentId),
            eq(claimsTable.ownerUserId, conn.userId!),
            eq(claimsTable.resourceType, "file"),
            eq(claimsTable.status, "active"),
            sql`${claimsTable.expiresAt} > now()`,
            sql`lower(${claimsTable.resourceKey}) = lower(${path}::text)`,
          ),
        )
        .limit(1),
    );
    if (!claim) return { code: "CONFLICT", message: "The agent does not hold a claim on this file." };
    return null;
  }

  /** True while any connection has the document open (keeps it in memory). */
  public isDocumentJoined(docId: string): boolean {
    for (const conn of this.connections) if (conn.docs.has(docId)) return true;
    return false;
  }

  private async onHello(conn: Connection, msg: Extract<ClientMessage, { type: "hello" }>): Promise<void> {
    if (conn.userId) return;
    if (msg.protocol_version !== PROTOCOL_VERSION) {
      this.send(conn, { type: "error", code: "PROTOCOL_UNSUPPORTED", message: "Update CONFLUX to connect.", details: { required_version: PROTOCOL_VERSION } });
      conn.socket.close(CLOSE.PROTOCOL, "protocol unsupported");
      return;
    }
    try {
      const claims = await this.deps.tokens.verify(msg.access_token);
      if (!(await this.deps.sessions.isActive(claims.sessionId))) throw new Error("inactive");
      conn.userId = claims.userId;
      conn.sessionId = claims.sessionId;
      conn.deviceId = claims.deviceId;
      conn.tenant = await this.loadTenant(claims.userId);
      this.deps.log?.("info", "realtime connected", { session_id: claims.sessionId });
      this.send(conn, { type: "auth.ok", session_id: claims.sessionId, user_id: claims.userId, heartbeat_interval_ms: HEARTBEAT_INTERVAL_MS });
    } catch (error) {
      // Why a live connection was refused (never the token itself): expired, wrong key, revoked session.
      this.deps.log?.("warn", "realtime hello rejected", { reason: error instanceof Error ? error.message : String(error) });
      this.send(conn, { type: "error", code: "AUTH_REQUIRED", message: "Sign in again." });
      conn.socket.close(CLOSE.AUTH, "authentication failed");
    }
  }

  private async onRefresh(conn: Connection, token: string): Promise<void> {
    try {
      const claims = await this.deps.tokens.verify(token);
      if (claims.userId !== conn.userId || !(await this.deps.sessions.isActive(claims.sessionId))) throw new Error("mismatch");
      conn.sessionId = claims.sessionId;
      this.send(conn, { type: "auth.ok", session_id: claims.sessionId, user_id: claims.userId, heartbeat_interval_ms: HEARTBEAT_INTERVAL_MS });
    } catch {
      conn.socket.close(CLOSE.AUTH, "refresh failed");
    }
  }

  private async loadTenant(userId: string): Promise<Tenant> {
    const rows = await withTenant(this.deps.db, { userId, orgIds: [], orgRoles: new Map() }, (tx) =>
      tx
        .select({ organizationId: memberships.organizationId, role: memberships.role })
        .from(memberships)
        .where(and(eq(memberships.userId, userId), eq(memberships.status, "active"))),
    );
    return { userId, orgIds: rows.map((r) => r.organizationId), orgRoles: new Map(rows.map((r) => [r.organizationId, r.role as Role])) };
  }

  private async onSubscribe(conn: Connection, projectId: string): Promise<void> {
    if (conn.subscriptions.has(projectId)) {
      const sub = conn.subscriptions.get(projectId)!;
      this.send(conn, { type: "subscribe.ok", channel: `project:${projectId}`, head_sequence: sub.delivered });
      return;
    }
    // Memberships may have changed since hello (e.g. just added to an org).
    conn.tenant = await this.loadTenant(conn.userId!);
    let access;
    try {
      access = await withTenant(this.deps.db, conn.tenant, (tx) => requireProjectAccess(tx, conn.tenant!, projectId, "events.read"));
    } catch {
      // Same answer for "missing" and "not yours" (security.md #133).
      this.send(conn, { type: "error", code: "NOT_FOUND", message: "Project not found.", details: { channel: `project:${projectId}` } });
      return;
    }
    const sub: Subscription = {
      projectId,
      organizationId: access.project.organizationId,
      role: access.role,
      delivered: access.project.eventSequence,
      resumed: false,
      filling: null,
    };
    conn.subscriptions.set(projectId, sub);
    if (!this.byProject.has(projectId)) this.byProject.set(projectId, new Set());
    this.byProject.get(projectId)!.add(conn);
    this.send(conn, { type: "subscribe.ok", channel: `project:${projectId}`, head_sequence: access.project.eventSequence });
    this.presence?.join(conn, projectId);
  }

  /** COLLAB-005/007: replay after the client's checkpoint, or ask for a snapshot. */
  private async onResume(conn: Connection, projectId: string, after: number): Promise<void> {
    const sub = conn.subscriptions.get(projectId);
    if (!sub) {
      this.send(conn, { type: "error", code: "NOT_FOUND", message: "Subscribe first.", details: { project_id: projectId } });
      return;
    }
    const rows = await withTenant(this.deps.db, conn.tenant!, async (tx) => {
      const { project } = await requireProjectAccess(tx, conn.tenant!, projectId, "events.read");
      if (after > project.eventSequence || project.eventSequence - after > REPLAY_MAX_EVENTS) return { head: project.eventSequence, events: null };
      const events = await tx
        .select()
        .from(projectEvents)
        .where(and(eq(projectEvents.projectId, projectId), gt(projectEvents.sequence, after)))
        .orderBy(asc(projectEvents.sequence));
      return { head: project.eventSequence, events };
    });
    if (rows.events === null) {
      this.send(conn, { type: "sync.snapshot_required", project_id: projectId, head_sequence: rows.head });
      sub.delivered = rows.head;
      sub.resumed = true;
      return;
    }
    const events = rows.events.map(toEventDto);
    sub.delivered = Math.max(after, events.at(-1)?.sequence ?? after);
    sub.resumed = true;
    this.send(conn, {
      type: "event.batch",
      project_id: projectId,
      from_sequence: after + 1,
      to_sequence: sub.delivered,
      events,
      caught_up: true,
    });
  }

  private async deliver(conn: Connection, sub: Subscription, event: EventMessage): Promise<void> {
    if (event.sequence <= sub.delivered) return; // duplicate or already replayed
    if (event.sequence > sub.delivered + 1) {
      // Gap (NATS reordering or a missed message): fill from Postgres, in order.
      await this.fillGap(conn, sub, event.sequence);
      if (event.sequence <= sub.delivered) return;
    }
    this.sendEvent(conn, sub, event);
  }

  private fillGap(conn: Connection, sub: Subscription, upTo: number): Promise<void> {
    if (!sub.filling) {
      sub.filling = (async () => {
        const rows = await withTenant(this.deps.db, conn.tenant!, (tx) =>
          tx
            .select()
            .from(projectEvents)
            .where(and(eq(projectEvents.projectId, sub.projectId), gt(projectEvents.sequence, sub.delivered)))
            .orderBy(asc(projectEvents.sequence))
            .limit(Math.max(1, upTo - sub.delivered)),
        );
        for (const row of rows) {
          if (row.sequence === sub.delivered + 1) this.sendEvent(conn, sub, toEventDto(row) as EventMessage);
        }
      })().finally(() => {
        sub.filling = null;
      });
    }
    return sub.filling;
  }

  private sendEvent(conn: Connection, sub: Subscription, event: EventMessage): void {
    if (conn.socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      // Slow consumer: never drop durable events silently; disconnect so it replays (architecture.md #84).
      conn.socket.close(CLOSE.OVERLOADED, "slow consumer");
      return;
    }
    sub.delivered = event.sequence;
    this.send(conn, { type: "event", ...event });
    // Membership changes re-check authorization for this socket (plan §6).
    if (event.event_type === "member.removed" && event.payload["user_id"] === conn.userId) {
      this.unsubscribe(conn, sub.projectId);
      this.send(conn, { type: "subscription.revoked", channel: `project:${sub.projectId}` });
    }
  }

  private unsubscribe(conn: Connection, projectId: string): void {
    conn.subscriptions.delete(projectId);
    for (const [docId, joined] of conn.docs) if (joined.projectId === projectId) conn.docs.delete(docId);
    this.byProject.get(projectId)?.delete(conn);
    if (this.byProject.get(projectId)?.size === 0) this.byProject.delete(projectId);
    this.presence?.leave(conn, projectId);
  }

  private drop(conn: Connection): void {
    this.presence?.leaveAll(conn);
    for (const projectId of [...conn.subscriptions.keys()]) this.unsubscribe(conn, projectId);
    this.connections.delete(conn);
  }

  /** Heartbeat: terminate sockets silent for three intervals (dead peers, half-open TCP). */
  private sweep(): void {
    const deadline = Date.now() - HEARTBEAT_INTERVAL_MS * 3;
    for (const conn of this.connections) {
      if (conn.lastSeen < deadline) conn.socket.terminate();
      else if (conn.socket.readyState === conn.socket.OPEN) conn.socket.ping();
    }
  }

  public send(conn: Connection, message: Record<string, unknown>): void {
    if (conn.socket.readyState !== conn.socket.OPEN) return;
    conn.socket.send(JSON.stringify({ message_id: `msg_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`, timestamp: new Date().toISOString(), ...message }));
  }

  /** Sends to every authenticated subscriber of a project (presence fan-out). */
  public broadcast(projectId: string, message: Record<string, unknown>, except?: Connection): void {
    for (const conn of this.byProject.get(projectId) ?? []) {
      if (conn !== except) this.send(conn, message);
    }
  }
}
