import { eq } from "drizzle-orm";
import { z } from "zod";
import { users, type Database } from "@conflux/db";
import type { ClusterPresenceMessage, RealtimeCluster } from "./realtimeCluster";
import { deviceLabelSchema, type ClientMessage, type Connection, type PresenceHub, type RealtimeGateway } from "./realtimeServer";

/**
 * Presence (TASK-PRESENCE-001..007, collaboration.md #61, #88; techstack.md #39).
 *
 * Model (PRESENCE-001), per connection per project — a user with two devices shows twice
 * as two devices, collapsed by the client:
 *   { connection_id, user_id, display_name, project_id, status, active_file, cursor,
 *     selection, last_seen }
 * - status: active | idle | away (PRESENCE-002); disconnect → presence.left (PRESENCE-007)
 * - active_file: project-relative path only, validated at the gateway (PRESENCE-003)
 * - cursor / selection: line/column positions (PRESENCE-004/005)
 * - throttled to 10 updates/s per connection; excess updates are coalesced (PRESENCE-006)
 * - agents: the sender's agents and the file/tool each is on right now
 *   (docs/plans/multi-device-agents.md); validated and size-limited at the gateway
 * - device_label: the sender's own label for their device (docs/plans/website-parity.md, G2),
 *   opt-in plain text of at most 32 characters; null when none
 *
 * Presence is ephemeral: it is never written to the event store (collaboration.md #61).
 *
 * Several API instances: each instance owns the entries of its own sockets and relays every
 * change over the realtime cluster bus; the others keep a copy per origin instance and
 * forward it to their own project subscribers. Each instance re-announces its entries every
 * `CLUSTER_SNAPSHOT_MS`, and a copy not refreshed for `CLUSTER_EXPIRY_MS` (crashed or
 * partitioned instance) is removed with `presence.left`. A starting instance asks the others
 * for their entries.
 */
export interface AgentPresence {
  agent_id: string;
  current_file: string | null;
  current_tool: string | null;
}

export interface PresenceEntry {
  connection_id: string;
  user_id: string;
  display_name: string;
  project_id: string;
  status: "active" | "idle" | "away";
  active_file: string | null;
  cursor: { line: number; column: number } | null;
  selection: { start_line: number; start_column: number; end_line: number; end_column: number } | null;
  agents: AgentPresence[];
  device_label: string | null;
  last_seen: string;
}

const MIN_INTERVAL_MS = 100;
export const CLUSTER_SNAPSHOT_MS = 10_000;
export const CLUSTER_EXPIRY_MS = 35_000;

interface RemoteEntry {
  entry: PresenceEntry;
  origin: string;
  seenAt: number;
}

export class MemoryPresenceHub implements PresenceHub {
  /** projectId → connectionId → entry */
  private readonly entries = new Map<string, Map<string, PresenceEntry>>();
  private readonly lastSent = new Map<string, number>();
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private readonly names = new Map<string, string>();
  /** projectId → connectionId → entry owned by another API instance. */
  private readonly remote = new Map<string, Map<string, RemoteEntry>>();
  private clusterTimer: NodeJS.Timeout | null = null;

  public constructor(
    private readonly gateway: RealtimeGateway,
    private readonly db: Database,
    private readonly cluster?: RealtimeCluster,
  ) {
    if (cluster) {
      cluster.on({
        presence: (message) => this.onCluster(message),
        // Back on the bus (or connected late): re-announce ours and ask for everyone else's.
        reconnect: () => {
          this.announceAll();
          cluster.publishPresence({ kind: "hello" });
        },
      });
      this.clusterTimer = setInterval(() => {
        this.announceAll();
        this.expireRemote();
      }, CLUSTER_SNAPSHOT_MS);
      this.clusterTimer.unref();
      // Ask the running instances for their entries.
      cluster.publishPresence({ kind: "hello" });
    }
  }

  public stop(): void {
    if (this.clusterTimer) clearInterval(this.clusterTimer);
    this.clusterTimer = null;
  }

  public join(conn: Connection, projectId: string): void {
    void this.displayName(conn.userId!).then((name) => {
      if (!conn.subscriptions.has(projectId)) return;
      const entry: PresenceEntry = {
        connection_id: conn.id,
        user_id: conn.userId!,
        display_name: name,
        project_id: projectId,
        status: "active",
        active_file: null,
        cursor: null,
        selection: null,
        agents: [],
        device_label: null,
        last_seen: new Date().toISOString(),
      };
      if (!this.entries.has(projectId)) this.entries.set(projectId, new Map());
      this.entries.get(projectId)!.set(conn.id, entry);
      // The joiner gets the full list; everyone else gets the delta.
      this.gateway.send(conn, { type: "presence", project_id: projectId, members: this.list(projectId) });
      this.gateway.broadcast(projectId, { type: "presence.update", project_id: projectId, member: entry }, conn);
      this.cluster?.publishPresence({ kind: "update", project_id: projectId, member: { ...entry } });
    });
  }

  public update(conn: Connection, message: Extract<ClientMessage, { type: "presence.update" }>): void {
    const entry = this.entries.get(message.project_id)?.get(conn.id);
    if (!entry) return;
    entry.status = message.status;
    if (message.active_file !== undefined) entry.active_file = message.active_file;
    if (message.cursor !== undefined) entry.cursor = message.cursor;
    if (message.selection !== undefined) entry.selection = message.selection;
    if (message.device_label !== undefined) entry.device_label = message.device_label;
    if (message.agents !== undefined) {
      entry.agents = message.agents.map((a) => ({ agent_id: a.agent_id, current_file: a.current_file ?? null, current_tool: a.current_tool ?? null }));
    }
    entry.last_seen = new Date().toISOString();

    const key = `${conn.id}:${message.project_id}`;
    const now = Date.now();
    const wait = MIN_INTERVAL_MS - (now - (this.lastSent.get(key) ?? 0));
    if (wait <= 0) {
      this.flush(conn, message.project_id, key);
    } else if (!this.pending.has(key)) {
      // Coalesce: the latest state goes out once the window passes.
      this.pending.set(
        key,
        setTimeout(() => {
          this.pending.delete(key);
          this.flush(conn, message.project_id, key);
        }, wait),
      );
    }
  }

  public leave(conn: Connection, projectId: string): void {
    const key = `${conn.id}:${projectId}`;
    const timer = this.pending.get(key);
    if (timer) clearTimeout(timer);
    this.pending.delete(key);
    this.lastSent.delete(key);
    const removed = this.entries.get(projectId)?.delete(conn.id);
    if (this.entries.get(projectId)?.size === 0) this.entries.delete(projectId);
    if (removed) {
      this.gateway.broadcast(projectId, { type: "presence.left", project_id: projectId, connection_id: conn.id, user_id: conn.userId });
      this.cluster?.publishPresence({ kind: "left", project_id: projectId, connection_id: conn.id, ...(conn.userId ? { user_id: conn.userId } : {}) });
    }
  }

  public leaveAll(conn: Connection): void {
    for (const projectId of [...this.entries.keys()]) {
      if (this.entries.get(projectId)?.has(conn.id)) this.leave(conn, projectId);
    }
  }

  /** Everyone present in the project, on this instance and the others. */
  public list(projectId: string): PresenceEntry[] {
    return [...(this.entries.get(projectId)?.values() ?? []), ...[...(this.remote.get(projectId)?.values() ?? [])].map((r) => r.entry)];
  }

  private flush(conn: Connection, projectId: string, key: string): void {
    const entry = this.entries.get(projectId)?.get(conn.id);
    if (!entry) return;
    this.lastSent.set(key, Date.now());
    this.gateway.broadcast(projectId, { type: "presence.update", project_id: projectId, member: entry }, conn);
    this.cluster?.publishPresence({ kind: "update", project_id: projectId, member: { ...entry } });
  }

  // ------------------------------------------------------------- other API instances

  /** Re-announces every local entry (periodic refresh; answer to a starting instance). */
  private announceAll(): void {
    for (const [projectId, members] of this.entries) {
      this.cluster?.publishPresence({ kind: "snapshot", project_id: projectId, members: [...members.values()].map((m) => ({ ...m })) });
    }
  }

  private onCluster(message: ClusterPresenceMessage): void {
    if (message.kind === "hello") return this.announceAll();
    const projectId = message.project_id;
    if (!projectId) return;
    if (message.kind === "update" && message.member) {
      const entry = remoteEntry(message.member, projectId);
      if (entry) this.upsertRemote(projectId, message.origin, entry, true);
    } else if (message.kind === "left" && message.connection_id) {
      this.removeRemote(projectId, message.connection_id);
    } else if (message.kind === "snapshot" && message.members) {
      const listed = new Set<string>();
      for (const member of message.members) {
        const entry = remoteEntry(member, projectId);
        if (!entry) continue;
        listed.add(entry.connection_id);
        this.upsertRemote(projectId, message.origin, entry, false);
      }
      // That instance's sockets that are no longer present (a missed `left`).
      for (const [connectionId, remote] of [...(this.remote.get(projectId) ?? [])]) {
        if (remote.origin === message.origin && !listed.has(connectionId)) this.removeRemote(projectId, connectionId);
      }
    }
  }

  /** Stores another instance's entry; tells local subscribers when it is new or (`changed`) updated. */
  private upsertRemote(projectId: string, origin: string, entry: PresenceEntry, changed: boolean): void {
    if (!this.remote.has(projectId)) this.remote.set(projectId, new Map());
    const members = this.remote.get(projectId)!;
    const known = members.has(entry.connection_id);
    members.set(entry.connection_id, { entry, origin, seenAt: Date.now() });
    if (!known || changed) this.gateway.broadcast(projectId, { type: "presence.update", project_id: projectId, member: entry });
  }

  private removeRemote(projectId: string, connectionId: string): void {
    const members = this.remote.get(projectId);
    const remote = members?.get(connectionId);
    if (!members || !remote) return;
    members.delete(connectionId);
    if (members.size === 0) this.remote.delete(projectId);
    this.gateway.broadcast(projectId, { type: "presence.left", project_id: projectId, connection_id: connectionId, user_id: remote.entry.user_id });
  }

  /** Drops entries of instances that stopped announcing them (crashed or cut off). */
  private expireRemote(): void {
    const cutoff = Date.now() - CLUSTER_EXPIRY_MS;
    for (const [projectId, members] of [...this.remote]) {
      for (const [connectionId, remote] of [...members]) {
        if (remote.seenAt < cutoff) this.removeRemote(projectId, connectionId);
      }
    }
  }

  private async displayName(userId: string): Promise<string> {
    const cached = this.names.get(userId);
    if (cached) return cached;
    const [row] = await this.db.select({ name: users.displayName }).from(users).where(eq(users.id, userId)).limit(1);
    const name = row?.name ?? "Teammate";
    this.names.set(userId, name);
    return name;
  }
}

const position = z.object({ line: z.number().int().min(0), column: z.number().int().min(0) });
/** An entry relayed by another instance, re-validated with the gateway's own limits. */
const remotePresenceEntry = z.object({
  connection_id: z.string().max(128).regex(/^conn_[0-9a-f]{12}_[0-9]+$/),
  user_id: z.string().max(64),
  display_name: z.string().max(200),
  project_id: z.string().regex(/^proj_[0-9A-Z]{26}$/),
  status: z.enum(["active", "idle", "away"]),
  active_file: z.string().max(500).nullable(),
  cursor: position.nullable(),
  selection: z
    .object({ start_line: z.number().int().min(0), start_column: z.number().int().min(0), end_line: z.number().int().min(0), end_column: z.number().int().min(0) })
    .nullable(),
  agents: z
    .array(z.object({ agent_id: z.string().regex(/^agt_[0-9A-Z]{26}$/), current_file: z.string().max(500).nullable(), current_tool: z.string().max(64).nullable() }))
    .max(16),
  device_label: deviceLabelSchema.nullable().optional(),
  last_seen: z.string().max(40),
});

function remoteEntry(raw: Record<string, unknown>, projectId: string): PresenceEntry | null {
  const parsed = remotePresenceEntry.safeParse(raw);
  if (!parsed.success || parsed.data.project_id !== projectId) return null;
  return { ...parsed.data, device_label: parsed.data.device_label ?? null };
}
