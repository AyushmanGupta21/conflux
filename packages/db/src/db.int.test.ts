import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, withTenantTx, type DbHandle } from "./client";
import { newId } from "./ids";
import { MIGRATIONS_DIR, runMigrations } from "./migrate";
import * as schema from "./schema";
import { TEST_APP_URL, TEST_OWNER_URL, resetTestDatabase } from "./testing";

let app: DbHandle;

beforeAll(async () => {
  await resetTestDatabase();
  app = createDb(TEST_APP_URL, { max: 4 });
});

afterAll(async () => {
  await app?.close();
});

describe("migrations", () => {
  it("are idempotent", async () => {
    expect(await runMigrations(TEST_OWNER_URL)).toEqual([]);
  });

  it("refuse an edited, already-applied migration", async () => {
    const dir = mkdtempSync(join(tmpdir(), "conflux-mig-"));
    try {
      cpSync(MIGRATIONS_DIR, dir, { recursive: true });
      writeFileSync(join(dir, "0001_foundation.sql"), "-- tampered\n", { flag: "a" });
      await expect(runMigrations(TEST_OWNER_URL, dir)).rejects.toThrow(/modified after it was applied/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("create every column the typed schema declares", async () => {
    const client = new pg.Client({ connectionString: TEST_OWNER_URL });
    await client.connect();
    try {
      const { rows } = await client.query<{ table_name: string; column_name: string }>(
        "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'",
      );
      const actual = new Set(rows.map((r) => `${r.table_name}.${r.column_name}`));
      const tables = Object.values(schema).filter((v) => v instanceof PgTable) as PgTable[];
      expect(tables.length).toBeGreaterThan(10);
      for (const table of tables) {
        const cfg = getTableConfig(table);
        for (const column of cfg.columns) expect(actual).toContain(`${cfg.name}.${column.name}`);
      }
    } finally {
      await client.end();
    }
  });
});

describe("tenant isolation (RLS, security.md #257)", () => {
  const userA = newId("user");
  const userB = newId("user");
  const orgA = newId("organization");
  const orgB = newId("organization");
  const projA = newId("project");

  beforeAll(async () => {
    // Users are global (no RLS).
    await app.db.insert(schema.users).values([
      { id: userA, email: `${userA}@test.local`, displayName: "A" },
      { id: userB, email: `${userB}@test.local`, displayName: "B" },
    ]);
    await withTenantTx(app.db, { orgIds: [orgA], userId: userA }, async (tx) => {
      await tx.insert(schema.organizations).values({ id: orgA, name: "A", slug: `a-${orgA.toLowerCase()}` });
      await tx.insert(schema.memberships).values({ organizationId: orgA, userId: userA, role: "owner" });
      await tx.insert(schema.projects).values({ id: projA, organizationId: orgA, name: "P", slug: "p", createdBy: userA });
    });
    await withTenantTx(app.db, { orgIds: [orgB], userId: userB }, async (tx) => {
      await tx.insert(schema.organizations).values({ id: orgB, name: "B", slug: `b-${orgB.toLowerCase()}` });
      await tx.insert(schema.memberships).values({ organizationId: orgB, userId: userB, role: "owner" });
    });
  });

  it("shows rows only inside the scoped organisation", async () => {
    const inA = await withTenantTx(app.db, { orgIds: [orgA] }, (tx) => tx.select().from(schema.projects));
    expect(inA.map((p) => p.id)).toEqual([projA]);
    const inB = await withTenantTx(app.db, { orgIds: [orgB] }, (tx) => tx.select().from(schema.projects));
    expect(inB).toEqual([]);
  });

  it("returns nothing when application filters are bypassed without a scope", async () => {
    const rows = await app.db.select().from(schema.projects);
    expect(rows).toEqual([]);
  });

  it("rejects writes into another organisation", async () => {
    const error = (await withTenantTx(app.db, { orgIds: [orgB] }, (tx) =>
      tx.insert(schema.projects).values({ id: newId("project"), organizationId: orgA, name: "X", slug: "x", createdBy: userB }),
    ).catch((e: unknown) => e)) as { cause?: { message?: string } } | undefined;
    expect(error?.cause?.message).toMatch(/row-level security/);
  });

  it("lets a user discover only their own memberships before scoping", async () => {
    const mine = await withTenantTx(app.db, { orgIds: [], userId: userA }, (tx) => tx.select().from(schema.memberships));
    expect(mine.map((m) => m.organizationId)).toEqual([orgA]);
  });

  it("does not leak scope across pooled connections", async () => {
    await withTenantTx(app.db, { orgIds: [orgA] }, (tx) => tx.select().from(schema.projects));
    const after = await app.db.select().from(schema.projects).where(eq(schema.projects.id, projA));
    expect(after).toEqual([]);
  });

  it("rejects malformed scope ids", async () => {
    await expect(withTenantTx(app.db, { orgIds: ["org_x,org_y"] }, async () => 1)).rejects.toThrow(/Invalid organization id/);
  });
});

describe("connection resilience", () => {
  it("discards a connection whose query hit the read timeout instead of reusing it", async () => {
    // One connection, so a poisoned client would be handed straight to the next request.
    const handle = createDb(TEST_APP_URL, { max: 1, queryTimeoutMs: 300 });
    try {
      // Inside a drizzle transaction, as the API runs queries: drizzle releases the client
      // without an error, so only the fix keeps it out of the pool.
      await expect(withTenantTx(handle.db, { orgIds: [] }, (tx) => tx.execute(sql`select pg_sleep(30)`))).rejects.toThrow();

      const started = Date.now();
      const rows = await withTenantTx(handle.db, { orgIds: [] }, (tx) => tx.execute(sql`select 1 as ok`));
      expect(rows.rows[0]).toEqual({ ok: 1 });
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await handle.close();
    }
  }, 15_000);

  it("fails fast when no pooled connection becomes free", async () => {
    const handle = createDb(TEST_APP_URL, { max: 1, connectionTimeoutMs: 300, queryTimeoutMs: 0 });
    const held = await handle.pool.connect();
    try {
      await expect(handle.pool.query("select 1")).rejects.toThrow(/timeout/i);
    } finally {
      held.release();
      await handle.close();
    }
  }, 15_000);
});
