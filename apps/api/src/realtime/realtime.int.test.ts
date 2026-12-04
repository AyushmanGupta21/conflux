import type { AddressInfo } from "node:net";
import { connect, type NatsConnection } from "nats";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createDb, type DbHandle } from "@conflux/db";
import { createHarness, idemKey, type Harness, type TestUser } from "../testing/harness";
import { startEventConsumer } from "./natsConsumer";
import { ensureEventStream, OutboxPublisher } from "./outboxPublisher";
import { MemoryPresenceHub } from "./presenceHub";
import { CLOSE, PROTOCOL_VERSION, RealtimeGateway, type EventMessage } from "./realtimeServer";

const NATS_URL = process.env["CONFLUX_TEST_NATS_URL"] ?? "nats://127.0.0.1:4222";
const WORKER_URL =
  process.env["CONFLUX_TEST_WORKER_DATABASE_URL"] ?? "postgres://conflux_worker:conflux_worker_dev@127.0.0.1:5432/conflux_test";

let h: Harness;
let nc: NatsConnection;
let worker: DbHandle;
let gateway: RealtimeGateway;
let publisher: OutboxPublisher;
let wsUrl: string;
let alice: TestUser;
let bob: TestUser;
let carol: TestUser;
let projectId: string;

beforeAll(async () => {
  h = await createHarness();
  gateway = new RealtimeGateway({ db: h.db.db, tokens: h.tokens, sessions: h.sessions, allowedOrigins: ["https://app.conflux.test"] });
  gateway.setPresence(new MemoryPresenceHub(gateway, h.db.db));
  gateway.attach(h.app.server);
  await h.app.listen({ host: "127.0.0.1", port: 0 });
  wsUrl = `ws://127.0.0.1:${(h.app.server.address() as AddressInfo).port}/realtime`;

  nc = await connect({ servers: NATS_URL });
  await ensureEventStream(nc);
  worker = createDb(WORKER_URL, { max: 2 });
  publisher = new OutboxPublisher({ db: worker.db, js: nc.jetstream(), intervalMs: 50 });
  publisher.start();
  startEventConsumer(nc, gateway);

  alice = await h.signUp("Alice");
  bob = await h.signUp("Bob");
  carol = await h.signUp("Carol");
  projectId = (
    await h.app.inject({ method: "POST", url: "/api/v1/projects", headers: { ...alice.headers, "idempotency-key": idemKey() }, payload: { name: "Live" } })
  ).json().data.project_id;
  await h.addMember(alice, projectId, bob, "developer");
});

afterAll(async () => {
  await publisher?.stop();
  await gateway?.close();
  await nc?.drain();
  await worker?.close();
  await h?.close();
});

/** Minimal test client: queues every server message for awaiting. */
class Client {
  public readonly ws: WebSocket;
  private readonly queue: Array<Record<string, unknown>> = [];
  private waiters: Array<() => void> = [];
  public closed: { code: number } | null = null;

  public constructor(url = wsUrl, headers: Record<string, string> = {}) {
    this.ws = new WebSocket(url, { headers });
    this.ws.on("message", (d) => {
      this.queue.push(JSON.parse(d.toString()) as Record<string, unknown>);
      this.wake();
    });
    this.ws.on("close", (code) => {
      this.closed = { code };
      this.wake();
    });
    this.ws.on("error", () => undefined);
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const fn of w) fn();
  }

  public opened(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState === WebSocket.OPEN) return resolve();
      this.ws.once("open", () => resolve());
      this.ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      this.ws.once("error", reject);
    });
  }

  public send(message: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(message));
  }

  /** Waits for the next message matching `predicate` (consuming earlier non-matching ones is avoided). */
  public async next(predicate: (m: Record<string, unknown>) => boolean, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.queue.findIndex(predicate);
      if (index >= 0) return this.queue.splice(index, 1)[0]!;
      if (this.closed) throw new Error(`socket closed (${this.closed.code})`);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("timed out waiting for message");
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  public async closedWith(timeoutMs = 10_000): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    while (!this.closed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    return this.closed?.code ?? -1;
  }

  public close(): void {
    this.ws.close();
  }
}

async function authed(user: TestUser): Promise<Client> {
  const c = new Client();
  await c.opened();
  c.send({ type: "hello", protocol_version: PROTOCOL_VERSION, client_version: "test", access_token: user.token });
  await c.next((m) => m["type"] === "auth.ok");
  return c;
}

/** The project's latest event sequence. */
async function eventHead(): Promise<number> {
  const res = await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}/events?after_sequence=0&limit=1`, headers: alice.headers });
  expect(res.statusCode).toBe(200);
  return res.json().meta.head_sequence as number;
}

async function subscribed(user: TestUser, after = 0): Promise<Client> {
  const c = await authed(user);
  c.send({ type: "subscribe", channel: `project:${projectId}` });
  await c.next((m) => m["type"] === "subscribe.ok");
  c.send({ type: "sync.resume", project_id: projectId, after_sequence: after });
  return c;
}

const isEvent = (type?: string) => (m: Record<string, unknown>) => m["type"] === "event" && (!type || m["event_type"] === type);

async function createTask(user: TestUser, title: string) {
  return h.app.inject({ method: "POST", url: `/api/v1/projects/${projectId}/tasks`, headers: { ...user.headers, "idempotency-key": idemKey() }, payload: { title } });
}

describe("WebSocket authentication (TASK-COLLAB-001)", () => {
  it("accepts a valid token in the hello message", async () => {
    const c = await authed(alice);
    c.close();
  });

  it("rejects a bad token, messages before hello, and a stale protocol", async () => {
    const bad = new Client();
    await bad.opened();
    bad.send({ type: "hello", protocol_version: PROTOCOL_VERSION, access_token: "x".repeat(40) });
    expect((await bad.next((m) => m["type"] === "error"))["code"]).toBe("AUTH_REQUIRED");
    expect(await bad.closedWith()).toBe(CLOSE.AUTH);

    const early = new Client();
    await early.opened();
    early.send({ type: "subscribe", channel: `project:${projectId}` });
    expect(await early.closedWith()).toBe(CLOSE.AUTH);

    const old = new Client();
    await old.opened();
    old.send({ type: "hello", protocol_version: 0, access_token: alice.token });
    expect((await old.next((m) => m["type"] === "error"))["code"]).toBe("PROTOCOL_UNSUPPORTED");
    expect(await old.closedWith()).toBe(CLOSE.PROTOCOL);
  });

  it("refuses tokens in the URL and untrusted browser origins", async () => {
    await expect(new Client(`${wsUrl}?token=${alice.token}`).opened()).rejects.toThrow(/400/);
    await expect(new Client(wsUrl, { origin: "https://evil.test" }).opened()).rejects.toThrow(/403/);
    const allowed = new Client(wsUrl, { origin: "https://app.conflux.test" });
    await allowed.opened();
    allowed.close();
  });

  it("closes sockets that never say hello", async () => {
    const silent = new Client();
    await silent.opened();
    expect(await silent.closedWith(8_000)).toBe(CLOSE.HELLO_TIMEOUT);
  });
});

describe("subscription authorization (TASK-COLLAB-002)", () => {
  it("lets members subscribe and refuses everyone else the same way as a missing project", async () => {
    const c = await authed(carol);
    c.send({ type: "subscribe", channel: `project:${projectId}` });
    const err = await c.next((m) => m["type"] === "error");
    expect(err).toMatchObject({ code: "NOT_FOUND" });
    c.close();
  });
});

describe("envelope, sequence, replay, snapshot (TASK-COLLAB-003..007)", () => {
  it("replays from a checkpoint and then streams live events in order", async () => {
    const c = await subscribed(alice, 0);
    const batch = await c.next((m) => m["type"] === "event.batch");
    expect(batch).toMatchObject({ project_id: projectId, from_sequence: 1, caught_up: true });
    const replayed = batch["events"] as EventMessage[];
    expect(replayed.map((e) => e.sequence)).toEqual(replayed.map((_, i) => i + 1));
    const head = batch["to_sequence"] as number;

    await Promise.all(Array.from({ length: 6 }, (_, i) => createTask(bob, `burst ${i}`)));
    const live: EventMessage[] = [];
    while (live.length < 6) live.push((await c.next(isEvent("task.created"))) as unknown as EventMessage);
    // COLLAB-003 envelope fields, COLLAB-004 strictly increasing contiguous sequence.
    expect(Object.keys(live[0]!)).toEqual(
      expect.arrayContaining(["event_id", "sequence", "project_id", "actor", "event_type", "payload", "created_at", "schema_version"]),
    );
    expect(live.map((e) => e.sequence)).toEqual(Array.from({ length: 6 }, (_, i) => head + i + 1));
    expect((live[0]!.payload as { task: { title: string } }).task.title).toMatch(/^burst/);
    c.close();
  });

  it("fills gaps from Postgres instead of trusting delivery order", async () => {
    await publisher.stop(); // nothing reaches the gateway until we dispatch by hand
    const c = await subscribed(alice, 0);
    const head = (await c.next((m) => m["type"] === "event.batch"))["to_sequence"] as number;
    await createTask(alice, "gap one");
    await createTask(alice, "gap two");
    const events = (await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}/events?after_sequence=${head}`, headers: alice.headers })).json()
      .data as EventMessage[];
    expect(events).toHaveLength(2);
    await gateway.dispatch(events[1]!); // only the later one "arrives"
    const first = (await c.next(isEvent())) as unknown as EventMessage;
    const second = (await c.next(isEvent())) as unknown as EventMessage;
    expect([first.sequence, second.sequence]).toEqual([head + 1, head + 2]);
    await gateway.dispatch(events[0]!); // late duplicate is ignored
    await expect(c.next(isEvent(), 500)).rejects.toThrow(/timed out/);
    publisher.start();
    c.close();
  });

  it("asks for a snapshot when the checkpoint is ahead of the server", async () => {
    const c = await authed(alice);
    c.send({ type: "subscribe", channel: `project:${projectId}` });
    await c.next((m) => m["type"] === "subscribe.ok");
    c.send({ type: "sync.resume", project_id: projectId, after_sequence: 999_999 });
    expect(await c.next((m) => m["type"] === "sync.snapshot_required")).toMatchObject({ project_id: projectId });
    c.close();
  });

  it("revokes the stream when the member is removed", async () => {
    const dave = await h.signUp("Dave");
    await h.addMember(alice, projectId, dave, "member");
    const d = await subscribed(dave, 0);
    await d.next((m) => m["type"] === "event.batch");
    await h.app.inject({ method: "DELETE", url: `/api/v1/projects/${projectId}/members/${dave.userId}`, headers: alice.headers });
    await d.next(isEvent("member.removed"));
    expect(await d.next((m) => m["type"] === "subscription.revoked")).toMatchObject({ channel: `project:${projectId}` });
    await createTask(alice, "after removal");
    await expect(d.next(isEvent("task.created"), 1500)).rejects.toThrow(/timed out/);
    d.close();
  });

  it("closes the sockets of a revoked session", async () => {
    const c = await authed(bob);
    gateway.revokeSession(c ? (await h.tokens.verify(bob.token)).sessionId : "");
    expect(await c.closedWith()).toBe(CLOSE.AUTH);
  });
});

describe("presence (TASK-PRESENCE-001..007)", () => {
  it("shares who is here, what they are looking at, and when they leave", async () => {
    const a = await subscribed(alice, 0);
    const b = await subscribed(bob, 0);
    const list = await b.next((m) => m["type"] === "presence");
    const members = list["members"] as Array<{ user_id: string; display_name: string }>;
    expect(members.map((m) => m.user_id)).toEqual(expect.arrayContaining([alice.userId, bob.userId]));

    a.send({ type: "presence.update", project_id: projectId, status: "active", active_file: "src/orders.ts", cursor: { line: 4, column: 2 } });
    const update = await b.next((m) => m["type"] === "presence.update" && (m["member"] as { user_id: string }).user_id === alice.userId && (m["member"] as { active_file: string | null }).active_file === "src/orders.ts");
    expect(update["member"]).toMatchObject({ display_name: "Alice", cursor: { line: 4, column: 2 }, status: "active" });

    // Absolute paths never leave the device.
    a.send({ type: "presence.update", project_id: projectId, status: "active", active_file: "C:\\Users\\alice\\secret.ts" });
    expect((await a.next((m) => m["type"] === "error"))["code"]).toBe("VALIDATION_ERROR");

    // Throttled: a burst collapses to a few updates carrying the latest state.
    for (let i = 0; i < 30; i += 1) a.send({ type: "presence.update", project_id: projectId, status: "active", cursor: { line: i, column: 0 } });
    await new Promise((r) => setTimeout(r, 600));
    const burst: Array<{ cursor: { line: number } }> = [];
    for (;;) {
      try {
        burst.push((await b.next((m) => m["type"] === "presence.update", 200))["member"] as { cursor: { line: number } });
      } catch {
        break;
      }
    }
    expect(burst.length).toBeLessThan(15);
    expect(burst.at(-1)?.cursor.line).toBe(29);

    a.close();
    expect(await b.next((m) => m["type"] === "presence.left")).toMatchObject({ user_id: alice.userId });
    b.close();
  });

  it("carries what each of the sender's agents is doing, validated and size-limited, without storing it", async () => {
    const agentA = "agt_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const agentB = "agt_01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const a = await subscribed(alice, 0);
    const b = await subscribed(bob, 0);
    await b.next((m) => m["type"] === "presence");
    const headBefore = await eventHead();

    type Member = { user_id: string; status: string; active_file: string | null; agents?: Array<Record<string, unknown>> };
    const fromAlice = (pred: (m: Member) => boolean) => (m: Record<string, unknown>) =>
      m["type"] === "presence.update" && (m["member"] as Member).user_id === alice.userId && pred(m["member"] as Member);

    a.send({
      type: "presence.update",
      project_id: projectId,
      status: "active",
      active_file: "README.md",
      agents: [
        { agent_id: agentA, current_file: "src/orders.ts", current_tool: "write_file" },
        { agent_id: agentB, current_tool: "mcp__github__list_issues" },
      ],
    });
    const update = await b.next(fromAlice((m) => (m.agents ?? []).length === 2));
    expect((update["member"] as Member).agents).toEqual([
      { agent_id: agentA, current_file: "src/orders.ts", current_tool: "write_file" },
      { agent_id: agentB, current_file: null, current_tool: "mcp__github__list_issues" },
    ]);
    expect((update["member"] as Member).active_file).toBe("README.md");

    // A human-only update keeps the agents; an explicit list replaces them.
    await new Promise((r) => setTimeout(r, 150));
    a.send({ type: "presence.update", project_id: projectId, status: "idle" });
    const kept = await b.next(fromAlice((m) => m.status === "idle"));
    expect((kept["member"] as Member).agents).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 150));
    a.send({ type: "presence.update", project_id: projectId, status: "active", agents: [] });
    expect(((await b.next(fromAlice((m) => m.status === "active" && (m.agents ?? []).length === 0)))["member"] as Member).agents).toEqual([]);

    // Rejected: absolute paths, traversal, bad ids, odd tool names, unknown fields, too many or duplicate agents.
    const bad: Array<Array<Record<string, unknown>>> = [
      [{ agent_id: agentA, current_file: "C:\\Users\\alice\\secret.ts" }],
      [{ agent_id: agentA, current_file: "/etc/passwd" }],
      [{ agent_id: agentA, current_file: "../outside.ts" }],
      [{ agent_id: "agent-1" }],
      [{ agent_id: agentA, current_tool: "rm -rf /" }],
      [{ agent_id: agentA, current_tool: "x".repeat(65) }],
      [{ agent_id: agentA, token: "secret" }],
      [{ agent_id: agentA }, { agent_id: agentA }],
      Array.from({ length: 17 }, (_, i) => ({ agent_id: `agt_01ARZ3NDEKTSV4RRFFQ69G5F${String(i).padStart(2, "0")}` })),
    ];
    for (const agents of bad) {
      a.send({ type: "presence.update", project_id: projectId, status: "active", agents });
      expect((await a.next((m) => m["type"] === "error"))["code"]).toBe("VALIDATION_ERROR");
    }

    // Ephemeral: presence never becomes a project event.
    expect(await eventHead()).toBe(headBefore);
    a.close();
    b.close();
  });

  it("carries the sender's own device label (opt-in, plain text, at most 32 characters) and its removal", async () => {
    const a = await subscribed(alice, 0);
    const b = await subscribed(bob, 0);
    const list = await b.next((m) => m["type"] === "presence");
    type Member = { user_id: string; status: string; device_label: string | null };
    // None by default.
    expect((list["members"] as Member[]).every((m) => m.device_label === null)).toBe(true);
    const fromAlice = (pred: (m: Member) => boolean) => (m: Record<string, unknown>) =>
      m["type"] === "presence.update" && (m["member"] as Member).user_id === alice.userId && pred(m["member"] as Member);

    a.send({ type: "presence.update", project_id: projectId, status: "active", device_label: "Desktop · Bengaluru" });
    expect(((await b.next(fromAlice((m) => m.device_label !== null)))["member"] as Member).device_label).toBe("Desktop · Bengaluru");
    // An update without it keeps it; null removes it.
    await new Promise((r) => setTimeout(r, 150));
    a.send({ type: "presence.update", project_id: projectId, status: "idle" });
    expect(((await b.next(fromAlice((m) => m.status === "idle")))["member"] as Member).device_label).toBe("Desktop · Bengaluru");
    await new Promise((r) => setTimeout(r, 150));
    a.send({ type: "presence.update", project_id: projectId, status: "active", device_label: null });
    expect(((await b.next(fromAlice((m) => m.status === "active")))["member"] as Member).device_label).toBeNull();

    // Refused: too long, control or invisible formatting characters, untrimmed, empty, not text.
    for (const device_label of ["x".repeat(33), "Desk\u0007top", "Desk\u202etop", "Desk\nTop", " Desktop", "", 42]) {
      a.send({ type: "presence.update", project_id: projectId, status: "active", device_label });
      expect((await a.next((m) => m["type"] === "error"))["code"]).toBe("VALIDATION_ERROR");
    }
    a.close();
    b.close();
  });
});
