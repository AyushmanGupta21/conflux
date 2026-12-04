import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { connect, type NatsConnection } from "nats";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { and, eq } from "drizzle-orm";
import { collabDocumentUpdates, withTenantTx } from "@conflux/db";
import { buildApp } from "../app";
import { CollabService } from "../collab/collabService";
import { collabRoutes } from "../collab/collabRoutes";
import { createHarness, idemKey, type Harness, type TestUser } from "../testing/harness";
import { MemoryPresenceHub } from "./presenceHub";
import { RealtimeCluster } from "./realtimeCluster";
import { PROTOCOL_VERSION, RealtimeGateway } from "./realtimeServer";

/**
 * Two API instances (two Fastify apps, two realtime gateways, two Collab services, two NATS
 * connections) sharing one Postgres and one NATS: live edits and presence made on one
 * instance reach the sockets of the other, are persisted once, and are never echoed back.
 */
const NATS_URL = process.env["CONFLUX_TEST_NATS_URL"] ?? "nats://127.0.0.1:4222";

interface Instance {
  app: FastifyInstance;
  collab: CollabService;
  gateway: RealtimeGateway;
  presence: MemoryPresenceHub;
  cluster: RealtimeCluster;
  nc: NatsConnection;
  url: string;
  logs: string[];
}

let h: Harness;
let A: Instance;
let B: Instance;
let alice: TestUser;
let bob: TestUser;
let projectId: string;

async function startInstance(app: FastifyInstance, collab: CollabService): Promise<Instance> {
  const nc = await connect({ servers: NATS_URL });
  const logs: string[] = [];
  const log = (_level: string, message: string) => void logs.push(message);
  const cluster = new RealtimeCluster(nc, log);
  const gateway = new RealtimeGateway({ db: h.db.db, tokens: h.tokens, sessions: h.sessions, allowedOrigins: [], collab, cluster, log });
  const presence = new MemoryPresenceHub(gateway, h.db.db, cluster);
  gateway.setPresence(presence);
  gateway.attach(app.server);
  cluster.start();
  await nc.flush(); // the cluster subscription is registered before anyone publishes
  await app.listen({ host: "127.0.0.1", port: 0 });
  return { app, collab, gateway, presence, cluster, nc, url: `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/realtime`, logs };
}

beforeAll(async () => {
  h = await createHarness();
  // Instance B: a second API process on the same database and NATS.
  const collabB = new CollabService(h.db.db);
  const appB = await buildApp({
    config: { NODE_ENV: "test", LOG_LEVEL: "silent", SERVICE_VERSION: "test", CORS_ALLOWED_ORIGINS: [] },
    auth: { sessions: h.sessions, tokens: h.tokens },
    db: h.db.db,
    routes: [collabRoutes({ db: h.db.db, collab: collabB })],
  });
  A = await startInstance(h.app, h.collab);
  B = await startInstance(appB, collabB);

  alice = await h.signUp("Alice");
  bob = await h.signUp("Bob");
  projectId = (
    await h.app.inject({ method: "POST", url: "/api/v1/projects", headers: { ...alice.headers, "idempotency-key": idemKey() }, payload: { name: "Cluster" } })
  ).json().data.project_id;
  await h.addMember(alice, projectId, bob, "developer");
});

afterAll(async () => {
  for (const i of [B, A]) {
    if (!i) continue;
    i.presence.stop();
    i.cluster.stop();
    await i.gateway.close();
    if (!i.nc.isClosed()) await i.nc.drain();
  }
  await B?.app.close();
  await h?.close();
});

const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

/** A socket client; as an editor it keeps a Y.Doc in sync like the desktop does. */
class Peer {
  public readonly doc = new Y.Doc();
  public readonly text = this.doc.getText("content");
  public readonly inbox: Array<Record<string, unknown>> = [];
  public agentId: string | null = null;
  private ws!: WebSocket;
  private documentId: string | null = null;
  private online = false;
  private n = 0;

  public constructor(
    private readonly user: TestUser,
    private readonly url: string,
  ) {
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === "remote" || !this.online || !this.documentId) return;
      this.n += 1;
      this.send({ type: "doc.update", document_id: this.documentId, update: b64(update), update_id: `u${this.n}`, ...(this.agentId ? { agent_id: this.agentId } : {}) });
    });
  }

  public async connect(): Promise<void> {
    this.ws = new WebSocket(this.url);
    this.ws.on("message", (d) => {
      const m = JSON.parse(d.toString()) as Record<string, unknown>;
      this.inbox.push(m);
      if ((m["type"] === "doc.sync" || m["type"] === "doc.update") && m["document_id"] === this.documentId) {
        Y.applyUpdate(this.doc, unb64(m["update"] as string), "remote");
        if (m["type"] === "doc.sync") this.online = true;
      }
    });
    await new Promise<void>((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
    this.send({ type: "hello", protocol_version: PROTOCOL_VERSION, access_token: this.user.token });
    await this.waitFor((m) => m["type"] === "auth.ok");
  }

  public async join(documentId: string): Promise<void> {
    this.documentId = documentId;
    this.send({ type: "doc.join", document_id: documentId, state_vector: b64(Y.encodeStateVector(this.doc)) });
    expect(await this.waitFor((m) => m["type"] === "doc.sync" || m["type"] === "error")).toMatchObject({ type: "doc.sync" });
  }

  public async subscribe(): Promise<void> {
    this.send({ type: "subscribe", channel: `project:${projectId}` });
    await this.waitFor((m) => m["type"] === "subscribe.ok");
  }

  public send(m: Record<string, unknown>): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  public async waitFor(pred: (m: Record<string, unknown>) => boolean, timeoutMs = 10_000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const i = this.inbox.findIndex(pred);
      if (i >= 0) return this.inbox.splice(i, 1)[0]!;
      if (Date.now() > deadline) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  public close(): void {
    this.online = false;
    this.ws.close();
  }
}

async function openDocument(user: TestUser, path: string): Promise<string> {
  const res = await h.app.inject({ method: "POST", url: `/api/v1/projects/${projectId}/documents`, headers: user.headers, payload: { path } });
  expect([200, 201], res.body).toContain(res.statusCode);
  return res.json().data.document_id as string;
}

async function settle(a: Peer, b: Peer, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (a.text.toString() !== b.text.toString()) {
    if (Date.now() > deadline) throw new Error(`did not converge: ${JSON.stringify(a.text.toString())} vs ${JSON.stringify(b.text.toString())}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function storedRows(documentId: string): Promise<number> {
  const rows = await withTenantTx(h.db.db, { orgIds: [alice.orgId] }, (tx) =>
    tx.select({ seq: collabDocumentUpdates.seq }).from(collabDocumentUpdates).where(and(eq(collabDocumentUpdates.documentId, documentId))),
  );
  return rows.length;
}

const post = (user: TestUser, suffix: string, payload: Record<string, unknown>) =>
  h.app.inject({ method: "POST", url: `/api/v1/projects/${projectId}${suffix}`, headers: user.headers, payload });

describe("live co-editing across API instances", () => {
  it("delivers an agent-attributed edit made on instance B to a client on instance A, stored once, never echoed", async () => {
    const path = "src/cluster-live.ts";
    const id = await openDocument(alice, path);
    const reg = await post(bob, "/agents", { client_agent_id: "bob-cluster-1", device_id: "bob-cluster-device", name: "Cluster Agent", role: "backend" });
    expect(reg.statusCode, reg.body).toBe(201);
    const agentId = reg.json().data.agent_id as string;
    const run = await post(bob, "/agent-runs", { agent_id: agentId, title: "cluster task" });
    expect(run.statusCode, run.body).toBe(201);
    const claim = await post(bob, "/claims", { agent_id: agentId, run_id: run.json().data.run.run_id, resource_type: "file", resource_key: path });
    expect(claim.statusCode, claim.body).toBe(201);

    const a = new Peer(alice, A.url);
    const b = new Peer(bob, B.url);
    await a.connect();
    await b.connect();
    await a.join(id);
    await b.join(id);

    // A human edit on A reaches B.
    a.text.insert(0, "line 1\nline 2\n");
    await a.waitFor((m) => m["type"] === "doc.ack");
    await settle(a, b);
    const rowsBefore = await storedRows(id);

    // Bob's agent edits on B; Alice (on A) sees it with the agent named.
    a.inbox.length = 0;
    b.inbox.length = 0;
    b.agentId = agentId;
    b.text.insert(b.text.length, "line 3 (by the agent)\n");
    expect(await b.waitFor((m) => m["type"] === "doc.ack")).toMatchObject({ document_id: id });
    const received = await a.waitFor((m) => m["type"] === "doc.update");
    expect(received["agent"]).toEqual({ agent_id: agentId, user_id: bob.userId });
    await settle(a, b);
    expect(a.text.toString()).toBe("line 1\nline 2\nline 3 (by the agent)\n");

    // Persisted exactly once (only by the instance that accepted it).
    await new Promise((r) => setTimeout(r, 300));
    expect(await storedRows(id)).toBe(rowsBefore + 1);
    // The sender's socket never gets its own update back.
    expect(b.inbox.some((m) => m["type"] === "doc.update")).toBe(false);
    // Both instances' in-memory copies hold the edit.
    for (const i of [A, B]) {
      const entry = await i.collab.load({ orgIds: [alice.orgId], userId: alice.userId }, id);
      expect(entry.doc.getText("content").toString()).toBe(a.text.toString());
    }

    // Authorization stays on the accepting instance: an attribution the agent may not make
    // (no claim on this file) is refused on B and never reaches A.
    const other = await post(bob, "/agents", { client_agent_id: "bob-cluster-2", device_id: "bob-cluster-device", name: "Idle Agent", role: "backend" });
    b.agentId = other.json().data.agent_id as string;
    a.inbox.length = 0;
    b.text.insert(0, "// refused\n");
    expect(await b.waitFor((m) => m["type"] === "error")).toMatchObject({ code: "CONFLICT" });
    await new Promise((r) => setTimeout(r, 300));
    expect(a.inbox.some((m) => m["type"] === "doc.update")).toBe(false);
    expect(await storedRows(id)).toBe(rowsBefore + 1);

    a.close();
    b.close();
  });

  it("a client joining on another instance gets the edits already made there", async () => {
    const id = await openDocument(alice, "src/cluster-join.ts");
    const a = new Peer(alice, A.url);
    await a.connect();
    await a.join(id);
    a.text.insert(0, "from A\n");
    await a.waitFor((m) => m["type"] === "doc.ack");
    const b = new Peer(bob, B.url);
    await b.connect();
    await b.join(id);
    expect(b.text.toString()).toBe("from A\n");
    b.text.insert(b.text.length, "from B\n");
    await settle(a, b);
    a.close();
    b.close();
  });

  it("compaction on one instance keeps updates stored by another that it has not seen", async () => {
    const id = await openDocument(alice, "src/cluster-compact.ts");
    const scope = { orgIds: [alice.orgId], userId: alice.userId };
    const onA = await A.collab.load(scope, id);
    const onB = await B.collab.load(scope, id);
    // B stores an update directly (no relay), so A's copy lacks it when A compacts.
    const writer = new Y.Doc();
    writer.getText("content").insert(0, "stored by B\n");
    await B.collab.apply(onB, Y.encodeStateAsUpdate(writer), bob.userId);
    await A.collab.compact(onA);
    const cold = await new CollabService(h.db.db).load(scope, id);
    expect(cold.doc.getText("content").toString()).toBe("stored by B\n");
    // And A's copy caught up from what it folded.
    expect(onA.doc.getText("content").toString()).toBe("stored by B\n");
  });

  it("shows presence across instances: join, update with agents, leave", async () => {
    const a = new Peer(alice, A.url);
    await a.connect();
    await a.subscribe();
    await a.waitFor((m) => m["type"] === "presence");

    const b = new Peer(bob, B.url);
    await b.connect();
    await b.subscribe();
    // Bob's list (on B) already includes Alice (on A).
    const list = await b.waitFor((m) => m["type"] === "presence");
    expect((list["members"] as Array<{ user_id: string }>).map((m) => m.user_id).sort()).toEqual([alice.userId, bob.userId].sort());
    // Alice learns Bob joined.
    type Member = { user_id: string; connection_id: string; active_file: string | null; agents: Array<{ agent_id: string }> };
    const joined = await a.waitFor((m) => m["type"] === "presence.update" && (m["member"] as Member).user_id === bob.userId);
    const bobConnection = (joined["member"] as Member).connection_id;

    const agentId = "agt_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    b.send({ type: "presence.update", project_id: projectId, status: "active", active_file: "src/cluster.ts", agents: [{ agent_id: agentId, current_file: "src/cluster.ts", current_tool: "edit_file" }] });
    const update = await a.waitFor(
      (m) => m["type"] === "presence.update" && (m["member"] as Member).user_id === bob.userId && (m["member"] as Member).active_file === "src/cluster.ts",
    );
    expect((update["member"] as Member).agents).toEqual([{ agent_id: agentId, current_file: "src/cluster.ts", current_tool: "edit_file" }]);

    b.close();
    expect(await a.waitFor((m) => m["type"] === "presence.left")).toMatchObject({ connection_id: bobConnection, user_id: bob.userId });
    a.close();
  });

  it("keeps working locally while NATS is down and catches the other instance up afterwards", async () => {
    const id = await openDocument(alice, "src/cluster-outage.ts");
    const onA = new Peer(alice, A.url);
    const b1 = new Peer(bob, B.url);
    const b2 = new Peer(alice, B.url);
    for (const p of [onA, b1, b2]) {
      await p.connect();
      await p.join(id);
    }
    onA.text.insert(0, "before\n");
    await settle(onA, b1);
    await settle(onA, b2);

    // Instance B loses NATS: its own sockets still see each other's edits.
    await B.nc.close();
    onA.inbox.length = 0;
    b1.text.insert(b1.text.length, "during outage\n");
    expect(await b1.waitFor((m) => m["type"] === "doc.ack")).toMatchObject({ document_id: id });
    await settle(b1, b2);
    expect(B.logs.some((l) => l.includes("publish failed"))).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(onA.text.toString()).toBe("before\n");

    // Once A resynchronises (as on a NATS reconnect) its socket gets what it missed.
    await A.gateway.resyncJoinedDocuments();
    await settle(onA, b1);
    expect(onA.text.toString()).toBe("before\nduring outage\n");
    for (const p of [onA, b1, b2]) p.close();
  });
});
