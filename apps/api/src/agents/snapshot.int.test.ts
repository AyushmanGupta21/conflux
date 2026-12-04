import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityItems, createDb, projectEvents, projectSnapshotBlobs, projectSnapshots } from "@conflux/db";
import { TEST_OWNER_URL } from "@conflux/db/testing";
import { createHarness, idemKey, type Harness, type TestUser } from "../testing/harness";
import { MAX_SNAPSHOT_FILE_BYTES, MAX_SNAPSHOT_FILES, SNAPSHOTS_KEPT_PER_MEMBER } from "./snapshotRoutes";

/**
 * Project snapshots (docs/plans/multi-device-agents.md, "Project snapshots"): Bob's folder
 * has code; Alice's is empty. Bob shares his project files; Alice's device copies them
 * exactly. Contents are stored once per project by sha256, so sharing again only uploads
 * what changed.
 */
let h: Harness;
let alice: TestUser; // owner
let bob: TestUser; // developer
let vera: TestUser; // member (viewer: reads, cannot publish)
let eve: TestUser; // another organisation
let projectId: string;

const api = (suffix: string, project = projectId) => `/api/v1/projects/${project}${suffix}`;
const sha = (s: string) => createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex");

async function post(user: TestUser, suffix: string, payload: unknown, headers: Record<string, string> = {}) {
  return h.app.inject({ method: "POST", url: api(suffix), headers: { ...user.headers, ...headers }, payload: payload as Record<string, unknown> });
}
async function get(user: TestUser, suffix: string) {
  return h.app.inject({ method: "GET", url: api(suffix), headers: user.headers });
}
async function asOwner<T>(fn: (db: ReturnType<typeof createDb>["db"]) => Promise<T>): Promise<T> {
  const owner = createDb(TEST_OWNER_URL, { max: 1 });
  try {
    return await fn(owner.db);
  } finally {
    await owner.close();
  }
}
/** Uploads what the server is missing (in chunks of `chunk`), then publishes. */
async function share(user: TestUser, files: Record<string, string>, withheld: Array<{ path: string; reason: string }> = [], chunk = 2) {
  const shas = Object.values(files).map(sha);
  const missing = await post(user, "/snapshot-blobs/missing", { sha256: shas });
  expect(missing.statusCode, missing.body).toBe(200);
  const need = new Set<string>(missing.json().data.missing);
  const texts = [...new Map(Object.values(files).map((t) => [sha(t), t])).entries()].filter(([s]) => need.has(s)).map(([, t]) => t);
  for (let i = 0; i < texts.length; i += chunk) {
    const res = await post(user, "/snapshot-blobs", { blobs: texts.slice(i, i + chunk).map((text) => ({ text, sha256: sha(text) })) });
    expect(res.statusCode, res.body).toBe(201);
  }
  const res = await post(user, "/snapshots", { files: Object.entries(files).map(([path, text]) => ({ path, sha256: sha(text) })), withheld });
  return { res, uploaded: texts.length };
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

const bobFiles = {
  "src/index.ts": "export const MARKER_INDEX = 1;\r\n// CRLF kept\r\n",
  "src/util.ts": "export const add = (a: number, b: number) => a + b;\n",
  "README.md": "# Shop\n",
  "package.json": '{ "name": "shop", "scripts": { "dev": "vite" } }\n',
  "scripts/dev.sh": "echo dev\n",
  "src/copy.ts": "export const add = (a: number, b: number) => a + b;\n",
};

describe("sharing project files", () => {
  let first: string;

  it("Bob publishes (chunked, deduped): exec_sensitive is computed here; the event carries counts, never contents", async () => {
    const { res, uploaded } = await share(bob, bobFiles, [
      { path: ".env", reason: "sensitive" },
      { path: "assets/logo.png", reason: "binary" },
    ]);
    // src/util.ts and src/copy.ts share one content.
    expect(uploaded).toBe(5);
    expect(res.statusCode, res.body).toBe(201);
    const data = res.json().data;
    first = data.snapshot_id;
    expect(first).toMatch(/^snp_/);
    expect(data.author).toEqual({ user_id: bob.userId, name: "Bob" });
    expect(data.file_count).toBe(6);
    expect(data.withheld_count).toBe(2);
    const exec = Object.fromEntries(data.files.map((f: { path: string; exec_sensitive: boolean }) => [f.path, f.exec_sensitive]));
    expect(exec).toEqual({ "src/index.ts": false, "src/util.ts": false, "README.md": false, "package.json": true, "scripts/dev.sh": true, "src/copy.ts": false });

    const events = await asOwner((db) => db.select().from(projectEvents).where(eq(projectEvents.projectId, projectId)));
    const published = events.filter((e) => e.eventType === "snapshot.published");
    expect(published).toHaveLength(1);
    expect(published[0]!.payload).toMatchObject({ snapshot_id: first, author_user_id: bob.userId, file_count: 6, withheld_count: 2 });
    const activity = await asOwner((db) => db.select().from(activityItems).where(eq(activityItems.projectId, projectId)));
    for (const row of [...events, ...activity]) expect(JSON.stringify(row)).not.toContain("MARKER_INDEX");
  });

  it("Alice lists the latest snapshots, reads the manifest and fetches byte-equal contents (CRLF included)", async () => {
    const list = await get(alice, "/snapshots");
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().data.map((s: { snapshot_id: string }) => s.snapshot_id)).toEqual([first]);
    const manifest = await get(vera, `/snapshots/${first}`);
    expect(manifest.statusCode, manifest.body).toBe(200);
    const files = manifest.json().data.files as Array<{ path: string; sha256: string; size: number }>;
    expect(files.map((f) => f.path).sort()).toEqual(Object.keys(bobFiles).sort());
    expect(manifest.json().data.withheld).toEqual([
      { path: ".env", reason: "sensitive" },
      { path: "assets/logo.png", reason: "binary" },
    ]);
    const res = await post(alice, `/snapshots/${first}/contents`, { sha256: files.map((f) => f.sha256) });
    expect(res.statusCode, res.body).toBe(200);
    const byHash = new Map((res.json().data.contents as Array<{ sha256: string; text: string }>).map((c) => [c.sha256, c.text]));
    expect(res.json().data.remaining).toEqual([]);
    for (const [path, text] of Object.entries(bobFiles)) {
      const f = files.find((x) => x.path === path)!;
      expect(byHash.get(f.sha256)).toBe(text);
      expect(f.size).toBe(Buffer.byteLength(text, "utf8"));
    }
  });

  it("publishing again only uploads what changed", async () => {
    const { res, uploaded } = await share(bob, { ...bobFiles, "src/util.ts": "export const add = (a: number, b: number) => a + b + 0;\n" });
    expect(res.statusCode, res.body).toBe(201);
    expect(uploaded).toBe(1);
    const latest = (await get(alice, "/snapshots")).json().data;
    expect(latest).toHaveLength(1);
    expect(latest[0].snapshot_id).toBe(res.json().data.snapshot_id);
  });

  it("only contents of the snapshot can be fetched; unknown snapshots are 404", async () => {
    const res = await post(alice, `/snapshots/${first}/contents`, { sha256: [sha("not in it")] });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details.reason).toBe("not_in_snapshot");
    expect((await get(alice, "/snapshots/snp_00000000000000000000000000")).statusCode).toBe(404);
  });
});

describe("authorization", () => {
  it("non-members cannot read or publish; viewers cannot publish", async () => {
    expect((await get(eve, "/snapshots")).statusCode).toBe(404);
    expect((await post(eve, "/snapshot-blobs", { blobs: [{ text: "x" }] })).statusCode).toBe(404);
    expect((await post(vera, "/snapshot-blobs", { blobs: [{ text: "x" }] })).statusCode).toBe(403);
    expect((await post(vera, "/snapshots", { files: [] })).statusCode).toBe(403);
  });

  it("a member cannot publish as someone else: the author is always the caller", async () => {
    const res = await post(alice, "/snapshots", { files: [], author_user_id: bob.userId });
    expect(res.statusCode).toBe(400);
    const own = await post(alice, "/snapshots", { files: [] });
    expect(own.statusCode, own.body).toBe(201);
    expect(own.json().data.author.user_id).toBe(alice.userId);
    const list = (await get(bob, "/snapshots")).json().data as Array<{ author: { user_id: string } }>;
    expect(list.map((s) => s.author.user_id).sort()).toEqual([alice.userId, bob.userId].sort());
  });
});

describe("refusals", () => {
  it("unsafe paths are refused", async () => {
    await share(bob, { "ok.ts": "ok\n" });
    for (const path of ["../escape.ts", "/etc/passwd", "C:/x.ts", ".git/config", "src/.conflux/x", "a/GIT~1/x", "con.ts", "a:b"]) {
      const res = await post(bob, "/snapshots", { files: [{ path, sha256: sha("ok\n") }] });
      expect(res.statusCode, `${path}: ${res.body}`).toBe(400);
    }
  });

  it("sensitive names, credentials, binaries, oversized files and hash mismatches are refused", async () => {
    const sensitive = await post(bob, "/snapshots", { files: [{ path: "config/.env.local", sha256: sha("ok\n") }] });
    expect(sensitive.json().error.details.reason).toBe("sensitive_path");
    const secret = await post(bob, "/snapshot-blobs", { blobs: [{ text: `const k = "AKIA${"A".repeat(16)}";\n` }] });
    expect(secret.statusCode).toBe(400);
    expect(secret.json().error.details).toMatchObject({ reason: "secret_content", kind: "AWS access key" });
    expect(secret.body).not.toContain("AKIA");
    const binary = await post(bob, "/snapshot-blobs", { blobs: [{ text: "a\u0000b" }] });
    expect(binary.json().error.details.reason).toBe("binary");
    const big = await post(bob, "/snapshot-blobs", { blobs: [{ text: "é".repeat(MAX_SNAPSHOT_FILE_BYTES / 2 + 1) }] });
    expect(big.json().error.details.reason).toBe("too_large");
    const mismatch = await post(bob, "/snapshot-blobs", { blobs: [{ text: "x", sha256: sha("y") }] });
    expect(mismatch.json().error.details.reason).toBe("sha_mismatch");
  });

  it("publishing before uploading contents is refused; duplicates and too many files too", async () => {
    const res = await post(bob, "/snapshots", { files: [{ path: "a.ts", sha256: sha("never uploaded") }] });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details).toMatchObject({ reason: "missing_content", missing_count: 1 });
    const dup = await post(bob, "/snapshots", { files: [{ path: "ok.ts", sha256: sha("ok\n") }], withheld: [{ path: "OK.ts", reason: "other" }] });
    expect(dup.json().error.details.reason).toBe("duplicate_path");
    const many = await post(bob, "/snapshots", { files: Array.from({ length: MAX_SNAPSHOT_FILES + 1 }, (_, i) => ({ path: `f${i}.ts`, sha256: sha("ok\n") })) });
    expect(many.statusCode).toBe(400);
  });
});

describe("retention", () => {
  it(`each member keeps their latest ${SNAPSHOTS_KEPT_PER_MEMBER}; contents nothing references are dropped (after the grace period)`, async () => {
    for (let i = 0; i < SNAPSHOTS_KEPT_PER_MEMBER + 1; i++) {
      const { res } = await share(bob, { "v.ts": `export const v = ${i};\n` });
      expect(res.statusCode, res.body).toBe(201);
    }
    const kept = await get(alice, `/snapshots?author_user_id=${bob.userId}`);
    expect(kept.json().data).toHaveLength(SNAPSHOTS_KEPT_PER_MEMBER);
    const rows = await asOwner((db) => db.select().from(projectSnapshots).where(eq(projectSnapshots.authorUserId, bob.userId)));
    expect(rows).toHaveLength(SNAPSHOTS_KEPT_PER_MEMBER);

    // Age every blob past the grace period; the next publish drops what nothing references.
    const gone = sha("export const v = 0;\n");
    await asOwner((db) => db.update(projectSnapshotBlobs).set({ createdAt: new Date(Date.now() - 2 * 24 * 3600 * 1000) }));
    const { res } = await share(bob, { "v.ts": "export const v = 9;\n" });
    expect(res.statusCode).toBe(201);
    const blobs = await asOwner((db) => db.select({ sha: projectSnapshotBlobs.sha256 }).from(projectSnapshotBlobs).where(eq(projectSnapshotBlobs.projectId, projectId)));
    const shas = new Set(blobs.map((b) => b.sha));
    expect(shas.has(gone)).toBe(false);
    expect(shas.has(sha("export const v = 3;\n"))).toBe(true);
  });
});
