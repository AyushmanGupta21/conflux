import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { createHarness, idemKey, type Harness, type TestUser } from "../testing/harness";
import { PROTOCOL_VERSION, RealtimeGateway } from "../realtime/realtimeServer";
import { COMPACT_AFTER_UPDATES, CollabService } from "./collabService";

let h: Harness;
let gateway: RealtimeGateway;
let wsUrl: string;
let alice: TestUser;
let bob: TestUser;
let mia: TestUser;
let projectId: string;

beforeAll(async () => {
  h = await createHarness();
  gateway = new RealtimeGateway({ db: h.db.db, tokens: h.tokens, sessions: h.sessions, allowedOrigins: [], collab: h.collab });
  gateway.attach(h.app.server);
  await h.app.listen({ host: "127.0.0.1", port: 0 });
  wsUrl = `ws://127.0.0.1:${(h.app.server.address() as AddressInfo).port}/realtime`;
  alice = await h.signUp("Alice");
  bob = await h.signUp("Bob");
  mia = await h.signUp("Mia");
  projectId = (
    await h.app.inject({ method: "POST", url: "/api/v1/projects", headers: { ...alice.headers, "idempotency-key": idemKey() }, payload: { name: "Docs" } })
  ).json().data.project_id;
  await h.addMember(alice, projectId, bob, "developer");
  await h.addMember(alice, projectId, mia, "member");
});

afterAll(async () => {
  await gateway?.close();
  await h?.close();
});

const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

/** A collaborating editor: a Y.Doc wired to the realtime socket like the desktop does. */
class Editor {
  public readonly doc = new Y.Doc();
  public readonly text = this.doc.getText("content");
  public ws!: WebSocket;
  public readonly inbox: Array<Record<string, unknown>> = [];
  public canEdit = false;
  /** Set while one of the user's agents is making the edits (live agent edits, slice 5). */
  public agentId: string | null = null;
  private online = false;
  private updates = 0;

  public constructor(
    private readonly user: TestUser,
    private readonly documentId: string,
  ) {
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "remote" && this.online) {
        this.updates += 1;
        this.send({
          type: "doc.update",
          document_id: this.documentId,
          update: b64(update),
          update_id: `u${this.updates}`,
          ...(this.agentId ? { agent_id: this.agentId } : {}),
        });
      }
    });
  }

  public async connect(): Promise<Record<string, unknown>> {
    this.ws = new WebSocket(wsUrl);
    this.ws.on("message", (d) => {
      const m = JSON.parse(d.toString()) as Record<string, unknown>;
      this.inbox.push(m);
      if ((m["type"] === "doc.sync" || m["type"] === "doc.update") && m["document_id"] === this.documentId) {
        Y.applyUpdate(this.doc, unb64(m["update"] as string), "remote");
      }
      if (m["type"] === "doc.sync") {
        this.canEdit = m["can_edit"] === true;
        // Send what the server lacks (offline edits) — the second half of the exchange.
        const missing = Y.encodeStateAsUpdate(this.doc, unb64(m["state_vector"] as string));
        if (this.canEdit && missing.byteLength > 2) this.send({ type: "doc.update", document_id: this.documentId, update: b64(missing) });
        this.online = true;
      }
    });
    await new Promise<void>((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
    this.send({ type: "hello", protocol_version: PROTOCOL_VERSION, access_token: this.user.token });
    await this.waitFor((m) => m["type"] === "auth.ok");
    this.send({ type: "doc.join", document_id: this.documentId, state_vector: b64(Y.encodeStateVector(this.doc)) });
    return this.waitFor((m) => m["type"] === "doc.sync" || m["type"] === "error");
  }

  public disconnect(): void {
    this.online = false;
    this.ws.close();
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
}

async function openDocument(user: TestUser, path: string, create?: boolean) {
  return h.app.inject({
    method: "POST",
    url: `/api/v1/projects/${projectId}/documents`,
    headers: user.headers,
    payload: create === undefined ? { path } : { path, create },
  });
}

async function settle(a: Editor, b: Editor, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (a.text.toString() !== b.text.toString()) {
    if (Date.now() > deadline) throw new Error(`did not converge: ${JSON.stringify(a.text.toString())} vs ${JSON.stringify(b.text.toString())}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("documents (TASK-COLLAB-008)", () => {
  it("creates a document once per path; only the creator seeds", async () => {
    const [first, second] = await Promise.all([openDocument(alice, "src/orders.ts"), openDocument(bob, "src/orders.ts")]);
    const created = [first.json().data.created, second.json().data.created].sort();
    expect(created).toEqual([false, true]);
    expect(first.json().data.document_id).toBe(second.json().data.document_id);
  });

  it("rejects absolute and escaping paths, and creation by read-only members", async () => {
    expect((await openDocument(alice, "C:\\secret.ts")).statusCode).toBe(400);
    expect((await openDocument(alice, "../outside.ts")).statusCode).toBe(400);
    expect((await openDocument(mia, "src/new.ts")).statusCode).toBe(403);
  });

  it("syncs edits both ways, persists before acknowledging, and survives a reload", async () => {
    const id = (await openDocument(alice, "src/shared.ts")).json().data.document_id as string;
    const a = new Editor(alice, id);
    const b = new Editor(bob, id);
    await a.connect();
    await b.connect();
    a.text.insert(0, "export const total = 1;\n");
    expect(await a.waitFor((m) => m["type"] === "doc.ack")).toMatchObject({ document_id: id });
    await settle(a, b);
    b.text.insert(b.text.length, "export const tax = 0.2;\n");
    await settle(a, b);
    expect(a.text.toString()).toBe("export const total = 1;\nexport const tax = 0.2;\n");

    // A fresh server instance (cold memory) rebuilds the same text from Postgres.
    const cold = new CollabService(h.db.db);
    const entry = await cold.load({ orgIds: [alice.orgId], userId: alice.userId }, id);
    expect(entry.doc.getText("content").toString()).toBe(a.text.toString());
    a.disconnect();
    b.disconnect();
  });

  it("merges offline edits from both sides on rejoin", async () => {
    const id = (await openDocument(alice, "src/offline.ts")).json().data.document_id as string;
    const a = new Editor(alice, id);
    const b = new Editor(bob, id);
    await a.connect();
    await b.connect();
    a.text.insert(0, "line one\n");
    await settle(a, b);

    b.disconnect(); // Bob goes offline and keeps typing
    b.text.insert(b.text.length, "bob offline\n");
    a.text.insert(0, "alice online\n");
    await a.waitFor((m) => m["type"] === "doc.ack");

    const b2 = new Editor(bob, id);
    Y.applyUpdate(b2.doc, Y.encodeStateAsUpdate(b.doc)); // restored from local persistence
    await b2.connect();
    await settle(a, b2);
    expect(a.text.toString()).toContain("alice online");
    expect(a.text.toString()).toContain("bob offline");
    expect(a.text.toString()).toContain("line one");
    a.disconnect();
    b2.disconnect();
  });

  it("lets read-only members watch but not edit", async () => {
    const id = (await openDocument(alice, "src/readonly.ts")).json().data.document_id as string;
    const a = new Editor(alice, id);
    const m = new Editor(mia, id);
    await a.connect();
    await m.connect();
    expect(m.canEdit).toBe(false);
    a.text.insert(0, "visible to members\n");
    await settle(a, m);
    m.send({ type: "doc.update", document_id: id, update: b64(Y.encodeStateAsUpdate(new Y.Doc())) });
    expect(await m.waitFor((x) => x["type"] === "error")).toMatchObject({ code: "FORBIDDEN" });
    a.disconnect();
    m.disconnect();
  });

  it("refuses non-members and malformed updates", async () => {
    const id = (await openDocument(alice, "src/private.ts")).json().data.document_id as string;
    const eve = await h.signUp("Eve");
    const e = new Editor(eve, id);
    expect(await e.connect()).toMatchObject({ type: "error", code: "NOT_FOUND" });
    e.text.insert(0, "intrusion");
    e.send({ type: "doc.update", document_id: id, update: b64(Y.encodeStateAsUpdate(e.doc)) });
    expect(await e.waitFor((x) => x["type"] === "error")).toMatchObject({ code: "NOT_FOUND" });
    const a = new Editor(alice, id);
    await a.connect();
    a.send({ type: "doc.update", document_id: id, update: Buffer.from("not yjs").toString("base64") });
    expect(await a.waitFor((x) => x["type"] === "error")).toMatchObject({ code: "VALIDATION_ERROR" });
    a.disconnect();
    e.disconnect();
  });

  it("compacts the log without changing the content", async () => {
    const id = (await openDocument(alice, "src/busy.ts")).json().data.document_id as string;
    const a = new Editor(alice, id);
    await a.connect();
    for (let i = 0; i < COMPACT_AFTER_UPDATES + 20; i += 1) {
      a.text.insert(a.text.length, `${i % 10}`);
      await a.waitFor((m) => m["type"] === "doc.ack");
    }
    const cold = new CollabService(h.db.db);
    const entry = await cold.load({ orgIds: [alice.orgId], userId: alice.userId }, id);
    expect(entry.doc.getText("content").toString()).toBe(a.text.toString());
    expect(entry.updatesSinceSnapshot).toBeLessThan(COMPACT_AFTER_UPDATES);
    a.disconnect();
  }, 120_000);

  it("converges under random concurrent edits (collaboration.md #312)", async () => {
    const id = (await openDocument(alice, "src/fuzz.ts")).json().data.document_id as string;
    const a = new Editor(alice, id);
    const b = new Editor(bob, id);
    await a.connect();
    await b.connect();
    let seed = 42;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let i = 0; i < 60; i += 1) {
      for (const ed of [a, b]) {
        const len = ed.text.length;
        if (len > 0 && rand() < 0.3) ed.text.delete(Math.floor(rand() * len), 1);
        else ed.text.insert(Math.floor(rand() * (len + 1)), String.fromCharCode(97 + Math.floor(rand() * 26)));
      }
    }
    await settle(a, b, 20_000);
    a.disconnect();
    b.disconnect();
  }, 60_000);
});

describe("live agent edits (docs/plans/multi-device-agents.md, slice 5)", () => {
  const post = (user: TestUser, suffix: string, payload: Record<string, unknown>) =>
    h.app.inject({ method: "POST", url: `/api/v1/projects/${projectId}${suffix}`, headers: user.headers, payload });

  async function agentWithRun(user: TestUser, clientId: string, name: string): Promise<{ agentId: string; runId: string }> {
    const reg = await post(user, "/agents", { client_agent_id: clientId, device_id: `${clientId}-device`, name, role: "backend" });
    expect(reg.statusCode, reg.body).toBe(201);
    const agentId = reg.json().data.agent_id as string;
    const run = await post(user, "/agent-runs", { agent_id: agentId, title: `${name} task` });
    expect(run.statusCode, run.body).toBe(201);
    return { agentId, runId: run.json().data.run.run_id as string };
  }

  it("looks a document up without creating it when asked (create: false)", async () => {
    expect((await openDocument(bob, "src/nobody-shares.ts", false)).statusCode).toBe(404);
    expect((await openDocument(alice, "src/nobody-shares.ts", false)).statusCode).toBe(404);
    // The lookups did not create it.
    const created = await openDocument(alice, "src/nobody-shares.ts");
    expect(created.json().data.created).toBe(true);
    const found = await openDocument(bob, "src/nobody-shares.ts", false);
    expect(found.statusCode).toBe(200);
    expect(found.json().data).toMatchObject({ document_id: created.json().data.document_id, created: false, can_edit: true });
    // Read-only members get the same answers as before.
    expect((await openDocument(mia, "src/nobody-shares.ts", false)).json().data).toMatchObject({ created: false, can_edit: false });
    expect((await openDocument(mia, "src/still-nobody.ts", false)).statusCode).toBe(404);
  });

  it("names the agent on its edit, only while it is the sender's agent holding a claim on the file", async () => {
    const path = "src/agent-live.ts";
    const id = (await openDocument(alice, path)).json().data.document_id as string;
    const bobs = await agentWithRun(bob, "bob-live-1", "Refactor API");
    const idle = await agentWithRun(bob, "bob-live-2", "Docs Agent");
    const alices = await agentWithRun(alice, "alice-live-1", "Backend Agent");
    // Claimed in another casing: claim keys compare case-insensitively.
    const claim = await post(bob, "/claims", { agent_id: bobs.agentId, run_id: bobs.runId, resource_type: "file", resource_key: "src/Agent-Live.ts" });
    expect(claim.statusCode, claim.body).toBe(201);

    const a = new Editor(alice, id);
    const b = new Editor(bob, id);
    await a.connect();
    await b.connect();
    a.text.insert(0, "line 1\nline 2\nline 3\n");
    await settle(a, b);
    a.inbox.length = 0;

    // Bob's agent edits line 3; Alice's editor gets the change with the agent named.
    b.agentId = bobs.agentId;
    b.text.insert(b.text.toString().indexOf("line 3") + "line 3".length, " (by the agent)");
    expect(await b.waitFor((m) => m["type"] === "doc.ack")).toMatchObject({ document_id: id });
    const received = await a.waitFor((m) => m["type"] === "doc.update");
    expect(received["agent"]).toEqual({ agent_id: bobs.agentId, user_id: bob.userId });
    await settle(a, b);
    expect(a.text.toString()).toBe("line 1\nline 2\nline 3 (by the agent)\n");

    // A human edit carries no agent.
    b.agentId = null;
    b.text.insert(0, "// bob\n");
    expect((await a.waitFor((m) => m["type"] === "doc.update"))["agent"]).toBeUndefined();
    await settle(a, b);

    const refused = async (agentId: string, code: string): Promise<void> => {
      const before = a.text.toString();
      b.inbox.length = 0;
      const probe = new Y.Doc();
      Y.applyUpdate(probe, Y.encodeStateAsUpdate(b.doc));
      probe.getText("content").insert(0, `// refused ${code}\n`);
      const update = b64(Y.encodeStateAsUpdate(probe, Y.encodeStateVector(b.doc)));
      b.send({ type: "doc.update", document_id: id, update, update_id: "refused", agent_id: agentId });
      const error = await b.waitFor((m) => m["type"] === "error");
      expect(error).toMatchObject({ code, details: { document_id: id, update_id: "refused", agent_id: agentId } });
      expect(b.inbox.some((m) => m["type"] === "doc.ack")).toBe(false);
      expect(a.text.toString()).toBe(before);
    };
    // Another member's agent: not Bob's to speak for.
    await refused(alices.agentId, "FORBIDDEN");
    // Bob's own agent without a claim on this file.
    await refused(idle.agentId, "CONFLICT");
    // Bob's agent once its run finished (the server released its claims).
    const finished = await post(bob, `/agent-runs/${bobs.runId}/finish`, { outcome: "completed", summary: "done" });
    expect(finished.statusCode, finished.body).toBe(200);
    await refused(bobs.agentId, "CONFLICT");

    // Nothing refused was stored.
    const cold = new CollabService(h.db.db);
    const entry = await cold.load({ orgIds: [alice.orgId], userId: alice.userId }, id);
    expect(entry.doc.getText("content").toString()).toBe("// bob\nline 1\nline 2\nline 3 (by the agent)\n");
    a.disconnect();
    b.disconnect();
  });

  it("checks edit rights first: a read-only member's agent edit is refused like any edit", async () => {
    const id = (await openDocument(alice, "src/agent-readonly.ts")).json().data.document_id as string;
    const m = new Editor(mia, id);
    await m.connect();
    expect(m.canEdit).toBe(false);
    const empty = b64(Y.encodeStateAsUpdate(new Y.Doc()));
    m.send({ type: "doc.update", document_id: id, update: empty, agent_id: "agt_01ARZ3NDEKTSV4RRFFQ69G5FAV" });
    expect(await m.waitFor((x) => x["type"] === "error")).toMatchObject({ code: "FORBIDDEN" });
    // A malformed agent id never reaches the handler.
    m.send({ type: "doc.update", document_id: id, update: empty, agent_id: "agt_nope" });
    expect(await m.waitFor((x) => x["type"] === "error")).toMatchObject({ code: "VALIDATION_ERROR" });
    m.disconnect();
  });
});
