---
name: database-schema-design
description: Designs CONFLUX database changes — server PostgreSQL 16 schema in packages/db (hand-written raw SQL migrations NNNN_snake_name.sql as the DDL source of truth, Drizzle ORM typed tables in src/schema.ts, prefixed ULID ids via newId(), organization_id on every tenant row with FORCE ROW LEVEL SECURITY tenant_isolation policies, guarded grants for conflux_app/conflux_worker, purposeful indexes and CHECK constraints) and the desktop's local SQLite migrations in apps/desktop/src-tauri. Use when adding or altering a table, column, index, constraint, id kind or RLS policy, or when a query needs a new index.
---

# Database schema design

## Purpose

Shape data so tenant isolation is enforced by Postgres itself, ids sort by time, limits are enforced
at the lowest layer, and every migration is forward-only and reproducible. The Drizzle schema only
*describes* tables for typed queries; SQL migrations *create* them.

## When to use

- New server table/column/index/constraint, or a new id prefix.
- A slow query or load-test finding that needs an index.
- A local (desktop) persistence change in SQLite.

## Inputs needed

- Requirement and data model notes in [docs/database.md](../../../docs/database.md) (e.g. §3.3 server canonical state).
- Access pattern: which queries (filters, order, page size) and who runs them (`conflux_app` API, `conflux_worker` sweeper).
- Tenancy: which organization owns each row; whether any row is visible across orgs (e.g. invitee-facing rows).
- Retention/size limits and what must never be stored (secrets, tokens; chat text kept out of events/logs).

## Step-by-step procedure

1. **Read precedents:** [migrations/0014_team_chat.sql](../../../packages/db/migrations/0014_team_chat.sql) (complete
   small table), [0002_tenant_rls.sql](../../../packages/db/migrations/0002_tenant_rls.sql) (`conflux_current_org_ids()`,
   `app.user_id`), [0010_load_test_indexes.sql](../../../packages/db/migrations/0010_load_test_indexes.sql) (index rationale),
   [0015_project_invitations.sql](../../../packages/db/migrations/0015_project_invitations.sql), and [src/schema.ts](../../../packages/db/src/schema.ts).
2. **Ids:** `text` primary key holding `<prefix>_<ULID>`. Add a kind to `ID_PREFIXES` in
   [src/ids.ts](../../../packages/db/src/ids.ts) (e.g. `chat: "cht"`) and generate with `newId("chat")`; validate
   client-supplied ids with `isId(kind, value)` or the same regex. ULIDs are time-ordered, so `id` can drive
   ordering/cursors.
3. **Write the migration** `packages/db/migrations/NNNN_snake_name.sql` with the next number. Start with a comment
   block explaining purpose, who reads/writes, and what is deliberately not stored. Columns snake_case;
   `organization_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE` on tenant rows;
   `created_at timestamptz NOT NULL DEFAULT now()`; `CHECK` constraints mirroring API limits
   (`CHECK (char_length(body) BETWEEN 1 AND 4000)`).
4. **RLS in the same migration:** `ENABLE` + `FORCE ROW LEVEL SECURITY`, then
   `CREATE POLICY tenant_isolation ON <t> USING (organization_id = ANY (conflux_current_org_ids())) WITH CHECK (…same…)`.
   Grants inside `DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'conflux_app') THEN GRANT … END IF; END $$;`
   — give `conflux_worker` only the columns/verbs it needs (see `0009_retention_sweeper.sql`).
5. **Indexes for real queries only**, named `<table>_<purpose>_idx`, with a comment naming the query
   (`chat_messages_project_idx ON chat_messages (project_id, id DESC)` serves newest-page and "before" paging).
   Use partial indexes for hot subsets (`WHERE status = 'running'`). Prefer `IF NOT EXISTS` when adding to existing tables.
6. **Typed table** in `src/schema.ts`: `pgTable("chat_messages", { id: text("id").primaryKey(), … createdAt: ts("created_at").notNull().defaultNow() })`,
   camelCase TS names mapped to snake_case columns, `$type<…>()` for enum-like text. `db.int.test.ts` fails if a
   declared column doesn't exist after migration.
7. **Apply and test:** `pnpm infra:up`, `pnpm db:migrate` (uses `DATABASE_OWNER_URL`, owner role only),
   `pnpm --filter @conflux/db test` (unit, e.g. ids) and `pnpm --filter @conflux/db test:integration`; then the API
   integration tests that use the table. Add an RLS test proving another org can't read/write rows.
8. **Local SQLite (desktop) changes**: add `apps/desktop/src-tauri/migrations/NNNN_name.sql` and append it to
   `MIGRATIONS` in `src-tauri/src/db/mod.rs` (ids are permanent once shipped; applied in a transaction and
   recorded in `_migrations`; the module's tests compare the applied count with `MIGRATIONS.len()`); run `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`.

## Project-specific conventions

- Migrations are forward-only and immutable: the runner stores a sha256 checksum per file in `schema_migrations`
  and refuses to continue on drift. Fix mistakes with a new migration.
- The API never connects as owner; `DATABASE_OWNER_URL` is for migrations only (see `docs/ops/env-reference.md`).
- Every query runs inside `withTenant` (API) so RLS applies; RLS is the backstop, permissions are the gate.
- Store user content once (e.g. `chat_messages.body`); events/activity carry ids only.
- Steering: [security](../../steering/security.md), [performance](../../steering/performance.md),
  [api-conventions](../../steering/api-conventions.md).

## Examples

Real table + RLS (abridged from `0014_team_chat.sql`):

```sql
CREATE TABLE chat_messages (
  id              text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id      text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  author_user_id  text NOT NULL REFERENCES users (id),
  body            text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (char_length(body) BETWEEN 1 AND 4000)
);
ALTER TABLE chat_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_messages FORCE ROW LEVEL SECURITY;
```

Illustrative (hypothetical) follow-up index from a measured slow query:

```sql
-- 0016_<name>.sql — "unread mentions for a member" scanned all project messages.
CREATE INDEX IF NOT EXISTS chat_mentions_member_idx ON chat_mentions (project_id, user_id, id DESC);
```

## Checklist

- [ ] New numbered migration with an explanatory header; no edits to applied migrations.
- [ ] Prefixed ULID id; new kind in `ID_PREFIXES` if needed.
- [ ] `organization_id` + `ENABLE`/`FORCE` RLS + `tenant_isolation` policy; guarded least-privilege grants.
- [ ] Constraints mirror API/IPC limits; FKs with deliberate `ON DELETE`.
- [ ] Indexes justified by named queries.
- [ ] `schema.ts` updated; db + API integration tests (including cross-org) pass.
- [ ] `docs/database.md` updated.

## Common pitfalls

- Editing a shipped migration (checksum drift blocks every environment).
- Forgetting `FORCE ROW LEVEL SECURITY` (table owner bypasses RLS) or the `WITH CHECK` clause.
- Granting `conflux_worker` whole-table access when it needs two columns.
- Adding the Drizzle table but not the SQL (works in types, fails at runtime).
- Using `serial`/UUID ids, breaking time ordering and prefix validation.

## Handoff notes

List migration file(s), tables/columns/indexes/policies, id kinds, grants, and test results (and whether
`pnpm db:migrate` was run against which environment). Use [HANDOFF_TEMPLATE.md](../../handoff/HANDOFF_TEMPLATE.md).
