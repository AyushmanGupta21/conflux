import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityItems, createDb, projectEvents } from "@conflux/db";
import { TEST_OWNER_URL } from "@conflux/db/testing";
import { createHarness, idemKey, type Harness, type TestUser } from "../testing/harness";
import { MAX_CHAT_MESSAGE, MAX_CHAT_MESSAGES_PER_MINUTE } from "./chatRoutes";

/** Team chat: the people of a shared project talk to each other. */
let h: Harness;
let alice: TestUser; // owner
let bob: TestUser; // developer
let vera: TestUser; // member (lowest role: still chats)
let eve: TestUser; // another organisation
let projectId: string;

const api = (suffix: string, project = projectId) => `/api/v1/projects/${project}${suffix}`;

async function say(user: TestUser, body: unknown, headers: Record<string, string> = {}) {
  return h.app.inject({ method: "POST", url: api("/chat"), headers: { ...user.headers, ...headers }, payload: body as Record<string, unknown> });
}
async function read(user: TestUser, query = "") {
  return h.app.inject({ method: "GET", url: api(`/chat${query}`), headers: user.headers });
}
async function asOwner<T>(fn: (db: ReturnType<typeof createDb>["db"]) => Promise<T>): Promise<T> {
  const owner = createDb(TEST_OWNER_URL, { max: 1 });
  try {
    return await fn(owner.db);
  } finally {
    await owner.close();
  }
}

beforeAll(async () => {
  h = await createHarness();
  alice = await h.signUp("Alice");
  bob = await h.signUp("Bob");
  vera = await h.signUp("Vera");
  eve = await h.signUp("Eve");
  projectId = (await h.app.inject({ method: "POST", url: "/api/v1/projects", headers: { ...alice.headers, "idempotency-key": idemKey() }, payload: { name: "Shop" } })).json().data
    .project_id as string;
  await h.addMember(alice, projectId, bob, "developer");
  await h.addMember(alice, projectId, vera, "member");
});

afterAll(async () => {
  await h?.close();
});

describe("team chat", () => {
  it("members write and everyone in the project reads it, oldest first, with names", async () => {
    const first = await say(alice, { body: "  Morning! I'm on the board UI.  " });
    expect(first.statusCode, first.body).toBe(201);
    const m = first.json().data;
    expect(m.message_id).toMatch(/^cht_[0-9A-Z]{26}$/);
    expect(m.body).toBe("Morning! I'm on the board UI.");
    expect(m.author).toEqual({ user_id: alice.userId, name: "Alice" });

    expect((await say(bob, { body: "I'll take the API." })).statusCode).toBe(201);
    expect((await say(vera, { body: "Line one\nline two" })).statusCode).toBe(201);

    for (const user of [alice, bob, vera]) {
      const res = await read(user);
      expect(res.statusCode, res.body).toBe(200);
      const data = res.json().data;
      expect(data.has_more).toBe(false);
      expect(data.messages.map((x: { body: string }) => x.body)).toEqual(["Morning! I'm on the board UI.", "I'll take the API.", "Line one\nline two"]);
      expect(data.messages.map((x: { author: { name: string } }) => x.author.name)).toEqual(["Alice", "Bob", "Vera"]);
    }
  });

  it("the live event and the activity item carry the id and author, never the text", async () => {
    const res = await say(bob, { body: "MARKER_SECRETISH_TEXT" });
    const id = res.json().data.message_id as string;
    const [event] = await asOwner((db) => db.select().from(projectEvents).where(and(eq(projectEvents.projectId, projectId), eq(projectEvents.eventType, "chat.message"))).orderBy(projectEvents.sequence));
    expect(event).toBeDefined();
    const events = await asOwner((db) => db.select().from(projectEvents).where(eq(projectEvents.eventType, "chat.message")));
    const mine = events.find((e) => (e.payload as Record<string, unknown>)["message_id"] === id)!;
    expect(mine.payload).toEqual({ message_id: id, author_user_id: bob.userId });
    expect(mine.actorId).toBe(bob.userId);
    const [activity] = await asOwner((db) => db.select().from(activityItems).where(eq(activityItems.resourceId, id)));
    expect(activity!.summary).toBe("Bob wrote in the team chat");
    expect(JSON.stringify(events)).not.toContain("MARKER_SECRETISH_TEXT");
    expect(JSON.stringify(activity)).not.toContain("MARKER_SECRETISH_TEXT");
  });

  it("pages back with `before`", async () => {
    const page = (await read(alice, "?limit=2")).json().data;
    expect(page.messages).toHaveLength(2);
    expect(page.has_more).toBe(true);
    const older = (await read(alice, `?limit=50&before=${page.messages[0].message_id}`)).json().data;
    expect(older.has_more).toBe(false);
    expect(older.messages.map((x: { body: string }) => x.body)).toEqual(["Morning! I'm on the board UI.", "I'll take the API."]);
    expect((await read(alice, "?before=not-an-id")).statusCode).toBe(400);
  });

  it("people outside the project neither read nor write it (404, as for any project)", async () => {
    expect((await read(eve)).statusCode).toBe(404);
    expect((await say(eve, { body: "hi" })).statusCode).toBe(404);
  });

  it("refuses empty, oversized and unexpected bodies; nobody writes as someone else", async () => {
    expect((await say(alice, { body: "   " })).statusCode).toBe(400);
    expect((await say(alice, { body: "x".repeat(MAX_CHAT_MESSAGE + 1) })).statusCode).toBe(400);
    expect((await say(alice, { body: "x".repeat(MAX_CHAT_MESSAGE) })).statusCode).toBe(201);
    expect((await say(alice, { body: "hi", author_user_id: bob.userId })).statusCode).toBe(400);
  });

  it("a retry with the same idempotency key does not post twice", async () => {
    const key = idemKey();
    const a = await say(bob, { body: "only once" }, { "idempotency-key": key });
    const b = await say(bob, { body: "only once" }, { "idempotency-key": key });
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(b.headers["idempotent-replayed"]).toBe("true");
    expect(b.json().data.message_id).toBe(a.json().data.message_id);
    const all = (await read(bob, "?limit=200")).json().data.messages as Array<{ body: string }>;
    expect(all.filter((x) => x.body === "only once")).toHaveLength(1);
  });

  it(`rate-limits each member to ${MAX_CHAT_MESSAGES_PER_MINUTE} messages a minute`, async () => {
    const already = ((await read(vera, "?limit=200")).json().data.messages as Array<{ author: { user_id: string } }>).filter((x) => x.author.user_id === vera.userId).length;
    for (let i = already; i < MAX_CHAT_MESSAGES_PER_MINUTE; i++) expect((await say(vera, { body: `msg ${i}` })).statusCode).toBe(201);
    const limited = await say(vera, { body: "one too many" });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe("RATE_LIMITED");
    // Others are not affected.
    expect((await say(alice, { body: "still fine" })).statusCode).toBe(201);
  });

  it("an archived project's chat is read-only", async () => {
    const archived = await h.app.inject({ method: "PATCH", url: api(""), headers: alice.headers, payload: { status: "archived" } });
    expect(archived.statusCode, archived.body).toBe(200);
    expect((await say(bob, { body: "after archive" })).statusCode).toBe(409);
    expect((await read(bob)).statusCode).toBe(200);
  });
});
