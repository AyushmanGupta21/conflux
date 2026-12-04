import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityItems, memberships, outbox, projectEvents, projectInvitations, projects } from "@conflux/db";
import { createDb } from "@conflux/db";
import { TEST_OWNER_URL } from "@conflux/db/testing";
import { createHarness, idemKey, type Harness, type TestUser } from "../testing/harness";

let h: Harness;
let alice: TestUser;
let bob: TestUser;
let carol: TestUser;

beforeAll(async () => {
  h = await createHarness();
  alice = await h.signUp("Alice");
  bob = await h.signUp("Bob");
  carol = await h.signUp("Carol");
});

afterAll(async () => {
  await h?.close();
});

/** Owner connection for assertions that must see across tenants. */
async function asOwner<T>(fn: (db: ReturnType<typeof createDb>["db"]) => Promise<T>): Promise<T> {
  const owner = createDb(TEST_OWNER_URL, { max: 1 });
  try {
    return await fn(owner.db);
  } finally {
    await owner.close();
  }
}

async function createProject(user: TestUser, name: string, key = idemKey()) {
  return h.app.inject({
    method: "POST",
    url: "/api/v1/projects",
    headers: { ...user.headers, "idempotency-key": key },
    payload: { name, description: `${name} description` },
  });
}

describe("create project (TASK-API-PROJECT-001)", () => {
  it("requires authentication and an idempotency key", async () => {
    expect((await h.app.inject({ method: "POST", url: "/api/v1/projects", payload: { name: "x" } })).statusCode).toBe(401);
    const res = await h.app.inject({ method: "POST", url: "/api/v1/projects", headers: alice.headers, payload: { name: "x" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details).toMatchObject({ header: "Idempotency-Key" });
  });

  it("creates the project, owner membership, events, outbox and activity atomically", async () => {
    const res = await createProject(alice, "Orders Platform");
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.data).toMatchObject({ name: "Orders Platform", slug: "orders-platform", your_role: "owner", version: 1, sync_sequence: 2 });
    expect(body.meta).toEqual({ event_sequence: 2 });
    expect(res.headers["etag"]).toBe('"1"');

    const id = body.data.project_id as string;
    const [events, box, activity] = await asOwner((db) =>
      Promise.all([
        db.select().from(projectEvents).where(eq(projectEvents.projectId, id)).orderBy(asc(projectEvents.sequence)),
        db.select().from(outbox).where(eq(outbox.projectId, id)),
        db.select().from(activityItems).where(eq(activityItems.projectId, id)),
      ]),
    );
    expect(events.map((e) => [e.sequence, e.eventType])).toEqual([
      [1, "project.created"],
      [2, "member.added"],
    ]);
    expect(box.map((o) => o.subject)).toContain(`conflux.events.${alice.orgId}.${id}.project.created`);
    expect(activity).toHaveLength(2);
  });

  it("replays the original response for a retried key and rejects a reused key", async () => {
    const key = idemKey();
    const first = await createProject(alice, "Retry Me", key);
    const retry = await createProject(alice, "Retry Me", key);
    expect(retry.statusCode).toBe(201);
    expect(retry.json().data.project_id).toBe(first.json().data.project_id);
    expect(retry.headers["idempotent-replayed"]).toBe("true");

    const misuse = await createProject(alice, "Different body", key);
    expect(misuse.statusCode).toBe(409);
    expect(misuse.json().error.code).toBe("IDEMPOTENCY_REPLAY");
  });

  it("creates exactly one project for concurrent requests with the same key", async () => {
    const key = idemKey();
    const results = await Promise.all(Array.from({ length: 5 }, () => createProject(alice, "Concurrent", key)));
    const ids = new Set(results.filter((r) => r.statusCode === 201).map((r) => r.json().data.project_id));
    expect(ids.size).toBe(1);
    const rows = await asOwner((db) => db.select().from(projects).where(and(eq(projects.organizationId, alice.orgId), eq(projects.name, "Concurrent"))));
    expect(rows).toHaveLength(1);
  });

  it("forbids creating in an organization you do not belong to", async () => {
    const res = await h.app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers: { ...bob.headers, "idempotency-key": idemKey() },
      payload: { name: "Sneaky", organization_id: alice.orgId },
    });
    expect(res.statusCode).toBe(404);
  });

  it("requires developer+ in the organization", async () => {
    // Bob becomes a plain member of Alice's org.
    await asOwner((db) => db.insert(memberships).values({ organizationId: alice.orgId, userId: bob.userId, role: "member" }));
    const res = await h.app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers: { ...bob.headers, "idempotency-key": idemKey() },
      payload: { name: "Member project", organization_id: alice.orgId },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("FORBIDDEN");
  });
});

describe("read and list (TASK-API-PROJECT-002/004)", () => {
  let projectId: string;
  beforeAll(async () => {
    projectId = (await createProject(alice, "Readable")).json().data.project_id;
  });

  it("returns metadata, sync sequence and summaries to members", async () => {
    const res = await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}`, headers: alice.headers });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      project_id: projectId,
      your_role: "owner",
      member_count: 1,
      sync_sequence: 2,
      task_summary: { total: 0, by_status: {} },
      active_agent_count: 0,
    });
  });

  it("hides the project from non-members with 404 (no existence leak)", async () => {
    const res = await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}`, headers: carol.headers });
    expect(res.statusCode).toBe(404);
    const malformed = await h.app.inject({ method: "GET", url: "/api/v1/projects/not-an-id", headers: carol.headers });
    expect(malformed.statusCode).toBe(400);
  });

  it("lists only authorized projects with stable cursor pagination", async () => {
    for (const name of ["Page A", "Page B", "Page C"]) await createProject(carol, name);
    const first = await h.app.inject({ method: "GET", url: "/api/v1/projects?limit=2", headers: carol.headers });
    const page1 = first.json();
    expect(page1.data.map((p: { name: string }) => p.name)).toEqual(["Page C", "Page B"]);
    const second = await h.app.inject({ method: "GET", url: `/api/v1/projects?limit=2&cursor=${page1.next_cursor}`, headers: carol.headers });
    expect(second.json().data.map((p: { name: string }) => p.name)).toEqual(["Page A"]);
    expect(second.json().next_cursor).toBeNull();

    const aliceList = await h.app.inject({ method: "GET", url: "/api/v1/projects?limit=200", headers: alice.headers });
    expect(aliceList.json().data.some((p: { name: string }) => p.name.startsWith("Page"))).toBe(false);
  });
});

describe("update (TASK-API-PROJECT-003)", () => {
  it("applies optimistic concurrency and emits events", async () => {
    const id = (await createProject(alice, "Mutable")).json().data.project_id;
    const stale = await h.app.inject({
      method: "PATCH",
      url: `/api/v1/projects/${id}`,
      headers: { ...alice.headers, "if-match": '"7"' },
      payload: { name: "Renamed" },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toMatchObject({ code: "RESOURCE_VERSION_CONFLICT", details: { expected_version: 7, current_version: 1 } });

    const ok = await h.app.inject({ method: "PATCH", url: `/api/v1/projects/${id}`, headers: { ...alice.headers, "if-match": '"1"' }, payload: { name: "Renamed" } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toMatchObject({ name: "Renamed", version: 2 });
    expect(ok.headers["etag"]).toBe('"2"');

    const archived = await h.app.inject({ method: "PATCH", url: `/api/v1/projects/${id}`, headers: alice.headers, payload: { status: "archived" } });
    expect(archived.json().data.status).toBe("archived");
    const types = await asOwner((db) => db.select({ t: projectEvents.eventType }).from(projectEvents).where(eq(projectEvents.projectId, id)).orderBy(asc(projectEvents.sequence)));
    expect(types.map((r) => r.t)).toEqual(["project.created", "member.added", "project.updated", "project.archived"]);
  });

  it("keeps sequences contiguous under concurrent writers", async () => {
    const id = (await createProject(alice, "Busy")).json().data.project_id;
    const writes = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        h.app.inject({ method: "PATCH", url: `/api/v1/projects/${id}`, headers: alice.headers, payload: { description: `edit ${i}` } }),
      ),
    );
    expect(writes.every((w) => w.statusCode === 200)).toBe(true);
    const seqs = await asOwner((db) => db.select({ s: projectEvents.sequence }).from(projectEvents).where(eq(projectEvents.projectId, id)).orderBy(asc(projectEvents.sequence)));
    expect(seqs.map((r) => r.s)).toEqual(Array.from({ length: 14 }, (_, i) => i + 1));
    const [p] = await asOwner((db) => db.select().from(projects).where(eq(projects.id, id)));
    expect(p!.eventSequence).toBe(14);
    expect(p!.version).toBe(13);
  });
});

describe("membership (TASK-API-PROJECT-005)", () => {
  let projectId: string;
  let dave: TestUser;
  beforeAll(async () => {
    dave = await h.signUp("Dave");
    projectId = (await createProject(alice, "Team")).json().data.project_id;
  });

  const members = (user: TestUser) => h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}/members`, headers: user.headers });

  it("inviting by email is an invitation: no access until they accept; then they read but do not administer", async () => {
    const email = (await members(alice)).json().data[0].email as string;
    expect(email).toContain("@test.local");
    const daveEmail = (await h.app.inject({ method: "GET", url: "/api/v1/me", headers: dave.headers })).json().data.user.email;
    const add = await h.app.inject({ method: "POST", url: `/api/v1/projects/${projectId}/members`, headers: alice.headers, payload: { email: daveEmail, role: "developer" } });
    expect(add.statusCode).toBe(201);
    expect(add.json().data).toMatchObject({ user_id: dave.userId, role: "developer", status: "invited" });
    const invitationId = add.json().data.invitation_id as string;
    expect(invitationId).toMatch(/^inv_[0-9A-Z]{26}$/);

    // Invited is not a member: the project stays hidden, and the members list shows them as invited.
    expect((await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}`, headers: dave.headers })).statusCode).toBe(404);
    expect((await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}/tasks`, headers: dave.headers })).statusCode).toBe(404);
    expect((await members(alice)).json().data.find((m: { user_id: string }) => m.user_id === dave.userId)).toMatchObject({ status: "invited" });
    const listed = (await h.app.inject({ method: "GET", url: "/api/v1/projects", headers: dave.headers })).json().data as Array<{ project_id: string }>;
    expect(listed.some((p) => p.project_id === projectId)).toBe(false);

    // Dave sees the invitation (with the project's name and who invited him), and accepts.
    const mine = (await h.app.inject({ method: "GET", url: "/api/v1/me/invitations", headers: dave.headers })).json().data;
    expect(mine).toEqual([expect.objectContaining({ invitation_id: invitationId, project_id: projectId, project_name: "Team", role: "developer", invited_by: { user_id: alice.userId, name: "Alice" } })]);
    // Nobody else can answer it.
    expect((await h.app.inject({ method: "POST", url: `/api/v1/me/invitations/${invitationId}/accept`, headers: carol.headers })).statusCode).toBe(404);
    const accept = await h.app.inject({ method: "POST", url: `/api/v1/me/invitations/${invitationId}/accept`, headers: dave.headers });
    expect(accept.statusCode, accept.body).toBe(200);
    expect(accept.json().data).toEqual({ project_id: projectId, role: "developer", joined: true });
    // Answered once only.
    expect((await h.app.inject({ method: "POST", url: `/api/v1/me/invitations/${invitationId}/accept`, headers: dave.headers })).statusCode).toBe(404);
    expect((await h.app.inject({ method: "GET", url: "/api/v1/me/invitations", headers: dave.headers })).json().data).toEqual([]);

    expect((await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}`, headers: dave.headers })).json().data.your_role).toBe("developer");
    const patch = await h.app.inject({ method: "PATCH", url: `/api/v1/projects/${projectId}`, headers: dave.headers, payload: { name: "Mine now" } });
    expect(patch.statusCode).toBe(403);
    const addOther = await h.app.inject({ method: "POST", url: `/api/v1/projects/${projectId}/members`, headers: dave.headers, payload: { user_id: carol.userId, role: "member" } });
    expect(addOther.statusCode).toBe(403);
    expect((await h.app.inject({ method: "POST", url: `/api/v1/projects/${projectId}/members`, headers: alice.headers, payload: { user_id: dave.userId, role: "member" } })).statusCode).toBe(409);
  });

  it("returns 404 for unknown users and prevents privilege escalation", async () => {
    const unknown = await h.app.inject({ method: "POST", url: `/api/v1/projects/${projectId}/members`, headers: alice.headers, payload: { email: "nobody@test.local", role: "member" } });
    expect(unknown.statusCode).toBe(404);
    // Make Dave an admin; an admin still cannot mint owners.
    await h.app.inject({ method: "PATCH", url: `/api/v1/projects/${projectId}/members/${dave.userId}`, headers: alice.headers, payload: { role: "admin" } });
    const mint = await h.app.inject({ method: "PATCH", url: `/api/v1/projects/${projectId}/members/${dave.userId}`, headers: dave.headers, payload: { role: "owner" } });
    expect(mint.statusCode).toBe(403);
    const demoteOwner = await h.app.inject({ method: "PATCH", url: `/api/v1/projects/${projectId}/members/${alice.userId}`, headers: dave.headers, payload: { role: "member" } });
    expect(demoteOwner.statusCode).toBe(403);
  });

  it("protects the last owner", async () => {
    const res = await h.app.inject({ method: "PATCH", url: `/api/v1/projects/${projectId}/members/${alice.userId}`, headers: alice.headers, payload: { role: "admin" } });
    expect(res.statusCode).toBe(409);
    const leave = await h.app.inject({ method: "DELETE", url: `/api/v1/projects/${projectId}/members/${alice.userId}`, headers: alice.headers });
    expect(leave.statusCode).toBe(409);
  });

  it("lets a member leave and loses access afterwards; every change is an event", async () => {
    const leave = await h.app.inject({ method: "DELETE", url: `/api/v1/projects/${projectId}/members/${dave.userId}`, headers: dave.headers });
    expect(leave.statusCode).toBe(200);
    expect((await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}`, headers: dave.headers })).statusCode).toBe(404);
    const types = await asOwner((db) => db.select({ t: projectEvents.eventType }).from(projectEvents).where(eq(projectEvents.projectId, projectId)).orderBy(asc(projectEvents.sequence)));
    expect(types.map((r) => r.t)).toEqual(["project.created", "member.added", "member.invited", "member.added", "member.updated", "member.removed"]);
  });

  it("an invitation can be declined, or cancelled by the inviter; neither grants access", async () => {
    const erin = await h.signUp("Erin");
    const invite = async () => {
      const res = await h.app.inject({ method: "POST", url: `/api/v1/projects/${projectId}/members`, headers: alice.headers, payload: { user_id: erin.userId, role: "member" } });
      expect(res.statusCode, res.body).toBe(201);
      return res.json().data.invitation_id as string;
    };
    // Declined.
    const first = await invite();
    expect((await h.app.inject({ method: "POST", url: `/api/v1/me/invitations/${first}/decline`, headers: erin.headers })).statusCode).toBe(200);
    expect((await h.app.inject({ method: "POST", url: `/api/v1/me/invitations/${first}/accept`, headers: erin.headers })).statusCode).toBe(404);
    expect((await members(alice)).json().data.some((m: { user_id: string }) => m.user_id === erin.userId)).toBe(false);

    // Cancelled before an answer (inviting again renews; one invitation per person).
    const second = await invite();
    expect(await invite()).toBe(second);
    // Someone outside the project cannot cancel it.
    expect((await h.app.inject({ method: "DELETE", url: `/api/v1/projects/${projectId}/members/${erin.userId}`, headers: carol.headers })).statusCode).toBe(404);
    expect((await h.app.inject({ method: "DELETE", url: `/api/v1/projects/${projectId}/members/${erin.userId}`, headers: alice.headers })).statusCode).toBe(200);
    expect((await h.app.inject({ method: "POST", url: `/api/v1/me/invitations/${second}/accept`, headers: erin.headers })).statusCode).toBe(404);
    expect((await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}`, headers: erin.headers })).statusCode).toBe(404);

    const types = await asOwner((db) => db.select({ t: projectEvents.eventType }).from(projectEvents).where(eq(projectEvents.projectId, projectId)).orderBy(asc(projectEvents.sequence)));
    expect(types.map((r) => r.t).slice(-5)).toEqual(["member.invited", "member.invitation_declined", "member.invited", "member.invited", "member.invitation_cancelled"]);
  });

  it("an expired invitation cannot be accepted", async () => {
    const finn = await h.signUp("Finn");
    const res = await h.app.inject({ method: "POST", url: `/api/v1/projects/${projectId}/members`, headers: alice.headers, payload: { user_id: finn.userId, role: "member" } });
    const id = res.json().data.invitation_id as string;
    await asOwner((db) => db.update(projectInvitations).set({ createdAt: new Date(Date.now() - 20 * 86400_000), expiresAt: new Date(Date.now() - 1000) }).where(eq(projectInvitations.id, id)));
    expect((await h.app.inject({ method: "GET", url: "/api/v1/me/invitations", headers: finn.headers })).json().data).toEqual([]);
    expect((await h.app.inject({ method: "POST", url: `/api/v1/me/invitations/${id}/accept`, headers: finn.headers })).statusCode).toBe(404);
    expect((await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}`, headers: finn.headers })).statusCode).toBe(404);
  });
});

describe("events and sync bootstrap (api.md #27-#28)", () => {
  let projectId: string;
  beforeAll(async () => {
    projectId = (await createProject(alice, "Synced")).json().data.project_id;
    for (let i = 0; i < 3; i += 1) {
      await h.app.inject({ method: "PATCH", url: `/api/v1/projects/${projectId}`, headers: alice.headers, payload: { description: `v${i}` } });
    }
  });

  it("replays events after a sequence, in order, to members only", async () => {
    const res = await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}/events?after_sequence=2&limit=2`, headers: alice.headers });
    const body = res.json();
    expect(body.data.map((e: { sequence: number }) => e.sequence)).toEqual([3, 4]);
    expect(body.meta).toEqual({ head_sequence: 5, has_more: true, next_after: 4 });
    expect(body.data[0]).toMatchObject({ event_type: "project.updated", actor: { type: "human", id: alice.userId }, schema_version: 1 });
    expect((await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}/events`, headers: carol.headers })).statusCode).toBe(404);
  });

  it("bootstraps by replay when close, and by snapshot otherwise", async () => {
    const replay = (await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}/sync/bootstrap?after=3`, headers: alice.headers })).json().data;
    expect(replay).toMatchObject({ mode: "REPLAY", head_sequence: 5 });
    expect(replay.events.map((e: { sequence: number }) => e.sequence)).toEqual([4, 5]);

    const snapshot = (await h.app.inject({ method: "GET", url: `/api/v1/projects/${projectId}/sync/bootstrap?after=999`, headers: alice.headers })).json().data;
    expect(snapshot).toMatchObject({ mode: "SNAPSHOT_REQUIRED", snapshot_sequence: 5, snapshot: { project: { project_id: projectId, sync_sequence: 5 } } });
    expect(snapshot.snapshot.members).toHaveLength(1);
  });
});
