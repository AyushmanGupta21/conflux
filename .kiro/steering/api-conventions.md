---
inclusion: fileMatch
fileMatchPattern: ["apps/api/src/**/*.ts", "packages/ipc/src/**/*.ts", "packages/db/src/**/*.ts", "packages/db/migrations/**/*.sql"]
---

# CONFLUX — API, IPC and Database Conventions

Canonical: [docs/api.md](../../docs/api.md), [docs/database.md](../../docs/database.md), [docs/guides/13-backend-and-auth.md](../../docs/guides/13-backend-and-auth.md). Reference implementation for a complete route: `apps/api/src/chat/chatRoutes.ts`. Security rules: [security.md](security.md).

## HTTP API (`apps/api`)

### Route modules

- One module per feature: `src/<feature>/<feature>Routes.ts` exporting `<feature>Routes(deps) => async (api) => { … }`.
- Register it in **both** `src/server.ts` and `src/testing/harness.ts`, or integration tests will not see it.
- All routes live under `API_PREFIX = "/api/v1"`. Paths are resource-oriented (`/projects/:projectId/chat`); params/query/body are zod schemas via `fastify-type-provider-zod`, objects `.strict()`.
- Guard every non-public route with `{ preHandler: [api.authenticate, api.resolveTenant] }`.

### Tenant isolation and authorization

```ts
const tenant = requireTenant(request);
const data = await withTenant(db, tenant, async (tx) => {
  const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "chat.read");
  …
});
```

- Every query runs inside `withTenant` (sets the Postgres RLS context). Never query with the raw `db` outside it in a request path.
- Permissions are named strings checked through `requireProjectAccess` / `requireOrgPermission` (`@conflux/permissions`: `canInProject`, `canInOrg`). Non-members get `NOT_FOUND`, not `FORBIDDEN`, so project existence is not leaked.
- The actor always comes from the session (`tenant.userId`), never from the body.

### Responses and errors

- Success: `return ok(request, reply, data, { status?, meta?, nextCursor? })` → `{ data, request_id, trace_id, next_cursor?, meta? }`. JSON fields are `snake_case`.
- Errors: `throw new ApiError(code, message?, details?)`. Codes (→ status): `AUTH_REQUIRED`/`AUTH_EXPIRED` 401, `FORBIDDEN` 403, `NOT_FOUND` 404, `GONE` 410, `VALIDATION_ERROR` 400, `CONFLICT`/`RESOURCE_VERSION_CONFLICT`/`IDEMPOTENCY_REPLAY`/`SYNC_REQUIRED` 409, `RATE_LIMITED` 429, `PROTOCOL_UNSUPPORTED` 426, `SERVER_UNAVAILABLE` 503 (full list in `src/errors.ts`). Do not add a code without updating `docs/api.md` and clients.
- Messages are user-safe; machine data goes in `details` (e.g. `{ limit, window_seconds }`).

### Writes

- Creates/side-effecting POSTs use `readIdempotencyKey` + `withIdempotency` (key from the `idempotency-key` header; replay sets `idempotent-replayed: true`). Never store secret or chat text in idempotency records — hash only.
- Concurrency: use an advisory lock or version check where a limit or invariant could be raced (see `lockAuthor`).
- Emit domain events in the same transaction with `queueEvent(tx, { organizationId, projectId, type, actor, correlationId: request.id, payload, activity })`. Event `type` is dotted (`chat.message`). Payloads carry ids, not content; clients refetch with their own access.
- Per-feature limits are exported constants (`MAX_CHAT_MESSAGE`, `CLAIM_TTL_MS`) and enforced server-side.

### Lists

Cursor pagination (`src/pagination.ts`: `DEFAULT_PAGE_SIZE` 50, `MAX_PAGE_SIZE` 200, `encodeCursor`/`decodeCursor`/`toPage`) returned via `nextCursor`. Fetch `limit + 1` to compute `has_more`.

## IPC contracts (`packages/ipc`)

- Every renderer ↔ Rust channel is declared in `src/channels.ts` inside `ipcChannels` as `"domain:action": { request, response }` zod schemas; push events in `src/events.ts` as `ipcEvents`.
- Names: `domain:action`, camelCase action (`team:listChat`, `cloud:respondInvitation`). Payload fields camelCase. Requests `.strict()`, with bounded strings/arrays and id regexes (e.g. `/^cht_[0-9A-Z]{26}$/`).
- Results: `IpcResult<T>` = `{ ok: true, data } | { ok: false, error: { code, message } }`; codes `INVALID_PAYLOAD`, `UNAUTHORIZED`, `NOT_FOUND`, `CONFLICT`, `INTERNAL_ERROR`.
- Adding a channel, in one change:
  1. schema in `channels.ts` (+ export types from `index.ts` if needed);
  2. Rust handler `r.add("domain:action", |ctx, req: Req| async move { … })` in `src-tauri/src/domains/<domain>`'s `register`, request struct mirroring the schema;
  3. policy mapping in `src-tauri/src/ipc/policy.rs` if the action is privileged;
  4. named method in `apps/desktop/src/renderer/src/bridge/confluxApi.ts`;
  5. contract test in `src/__tests__/ipcContracts.test.ts`;
  6. `node apps/desktop/scripts/check-channel-parity.mjs --strict` (needs a built binary).
- [docs/guides/03-ipc-guide.md](../../docs/guides/03-ipc-guide.md) still shows the Electron-era steps (`ipcMain`, preload); the list above reflects the Tauri code.

## Database (`packages/db`)

- Schema in `src/schema.ts` (Drizzle); IDs `newId(kind)` → `<prefix>_<ULID>` (`src/ids.ts`); add a prefix there for a new entity.
- Migrations: new file `migrations/NNNN_snake_case.sql` with the next number; never edit or renumber an applied migration. Applied by `pnpm db:migrate` using `DATABASE_OWNER_URL` (see [docs/ops/env-reference.md](../../docs/ops/env-reference.md)).
- Every tenant table gets RLS policies consistent with `0002_tenant_rls.sql` and grants for the `app`/`worker` roles as needed. A table without RLS is a security defect.
- Use `IF NOT EXISTS` for indexes; justify hot-path indexes (precedent: `0010_load_test_indexes.sql`).
- Keep `schema.ts` and SQL in sync in the same change; add/extend `db.int.test.ts` or the feature's `*.int.test.ts`.
- Desktop SQLite migrations are separate: `apps/desktop/src-tauri/migrations/NNNN_name.sql`, listed in `index.txt`.

## Verify

`pnpm --filter @conflux/api typecheck`, `pnpm --filter @conflux/api test`, `pnpm --filter @conflux/api test:integration` (infra up, test DB migrated), `pnpm --filter @conflux/db test`, and for IPC changes the desktop typecheck + parity check. Test patterns: [testing-standards.md](testing-standards.md).
