---
name: api-design
description: Designs and implements CONFLUX REST endpoints in apps/api (Fastify 5 + fastify-type-provider-zod + zod) — <feature>Routes.ts modules under /api/v1, strict zod params/query/body, authenticate + resolveTenant guards, withTenant (Postgres RLS) + requireProjectAccess with @conflux/permissions, the ok() success envelope, ApiError codes, idempotency-key on creates, cursor pagination, rate limits, and outbox events for realtime — registered in both src/server.ts and src/testing/harness.ts with *.int.test.ts coverage. Use when adding or changing an API route, response shape, error code, permission, or pagination.
---

# API design

## Purpose

Every server endpoint looks and fails the same way, is tenant-isolated by the database, and is
safe to retry. Clients (the Rust `TeamClient`, E2E helpers) branch on `code`, never on message text.

## When to use

- New resource or action on the API, or a change to an existing route's contract.
- New permission, error case, list endpoint, or realtime event type.

## Inputs needed

- Canonical requirement in [docs/api.md](../../../docs/api.md) (envelope §5, errors, pagination) and the feature doc
  (e.g. `docs/collaboration.md`).
- The table(s) involved — design them with `database-schema-design` first.
- Who may call it (project role per `packages/permissions/src/index.ts`) and whether agents may.
- Limits: sizes, page sizes, per-member rate.

## Step-by-step procedure

1. **Read the reference route:** [apps/api/src/chat/chatRoutes.ts](../../../apps/api/src/chat/chatRoutes.ts) (list + create
   with idempotency, rate limit, event), and [projects/projectRoutes.ts](../../../apps/api/src/projects/projectRoutes.ts)
   (cursor pagination with `nextCursor`).
2. **Path and verb:** resources under `/api/v1` (prefix applied by `API_PREFIX` in `app.ts`), project-scoped as
   `/projects/:projectId/<resource>`. Reuse `projectParams` from `agents/agentRoutes.ts`.
3. **Schemas:** zod for `params`, `querystring` (`z.coerce.number()` for numbers) and `body`, all `.strict()`;
   ids validated by prefix regex (`/^cht_[0-9A-Z]{26}$/`); export limits as constants (`MAX_CHAT_MESSAGE`).
4. **Module shape:** `export function <feature>Routes(deps: { db: Database }) { return async (api) => { const r = api.withTypeProvider<ZodTypeProvider>(); const guard = { preHandler: [api.authenticate, api.resolveTenant] }; … } }`.
5. **Authorize inside the tenant transaction:** `const tenant = requireTenant(request);`
   `await withTenant(db, tenant, async (tx) => { const { project } = await requireProjectAccess(tx, tenant, id, "<perm>"); … })`.
   Non-members get `NOT_FOUND` (no existence leak). Add new permissions to `PROJECT_PERMISSIONS`/`ORG_PERMISSIONS`
   in `packages/permissions` with the minimum role.
6. **Creates are idempotent:** `readIdempotencyKey(request, required)`, wrap the write in
   `withIdempotency(tx, { actorId, key, organizationId, hash: requestHash("POST", request.url, body) }, async () => ({ status: 201, body }))`,
   set `idempotent-replayed: true` when `result.replayed`. Don't store sensitive text in idempotency records.
7. **Respond** with `ok(request, reply, data, { status?, nextCursor?, meta? })` → `{ data, request_id, trace_id, next_cursor?, meta? }`.
   DTO fields are snake_case (`message_id`, `created_at` ISO strings). Lists: `pageQuerySchema` + `toPage(rows, limit)` +
   `nextCursor` from `src/pagination.ts` (opaque base64url of `(created_at, id)`, fetch `limit + 1`).
8. **Errors:** `throw new ApiError(code, message?, details?)` from `src/errors.ts` — `VALIDATION_ERROR` 400,
   `AUTH_REQUIRED` 401, `FORBIDDEN` 403, `NOT_FOUND` 404, `CONFLICT` 409, `IDEMPOTENCY_REPLAY` 409, `GONE` 410,
   `RATE_LIMITED` 429, `SERVER_UNAVAILABLE` 503, etc. Messages are human, specific and safe; details are structured.
9. **Rate limits:** route-level `config: { rateLimit: { max, timeWindow } }` via `@fastify/rate-limit` (see
   `authRoutes.ts`), or per-member in code under a `pg_advisory_xact_lock` so counts can't be raced (chat: 30/min).
10. **Events:** inside the same transaction, `queueEvent(tx, { organizationId, projectId, type: "<resource>.<verb>", actor, correlationId: request.id, payload: { ids only }, activity? })`
    — the outbox publishes to NATS and the realtime gateway fans out.
11. **Register** the module in **both** `src/server.ts` and `src/testing/harness.ts`.
12. **Test** in `<feature>.int.test.ts` with `createHarness()`, `h.signUp("Alice")`, `h.app.inject(...)`: happy path,
    validation, each role boundary, another org (404), idempotent replay, rate limit, pagination, event emitted.
    Run `pnpm --filter @conflux/api test` (unit) and `pnpm --filter @conflux/api test:integration`
    (needs `pnpm infra:up` and a migrated test DB; env in [docs/ops/env-reference.md](../../../docs/ops/env-reference.md)).
13. **Update** `docs/api.md` and wire the client side (`api-integration`).

## Project-specific conventions

- Never bypass `withTenant`; RLS (`conflux_current_org_ids()`) is the backstop, permissions are the gate.
- Author/actor is always the authenticated caller, never a body field.
- Events and activity carry ids and summaries, not user content or secrets.
- Steering: [api-conventions](../../steering/api-conventions.md), [security](../../steering/security.md),
  [testing-standards](../../steering/testing-standards.md).

## Examples

Real list handler core (from `chatRoutes.ts`):

```ts
const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "chat.read");
const rows = await tx.select().from(chatMessages).where(and(...filters)).orderBy(desc(chatMessages.id)).limit(q.limit + 1);
return { messages: await chatDtos(tx, rows.slice(0, q.limit).reverse()), has_more: rows.length > q.limit };
```

Real error with details:

```ts
throw new ApiError("RATE_LIMITED", `At most ${MAX_CHAT_MESSAGES_PER_MINUTE} messages a minute.`, { limit: MAX_CHAT_MESSAGES_PER_MINUTE, window_seconds: 60 });
```

## Checklist

- [ ] Strict zod schemas; ids and limits validated; limits exported.
- [ ] `authenticate` + `resolveTenant`; all DB work in `withTenant`; `requireProjectAccess` with a named permission.
- [ ] `ok()` envelope; snake_case DTOs; pagination via `next_cursor` (or documented variant).
- [ ] Creates accept `idempotency-key`; replay header set.
- [ ] Rate limit chosen; events queued in-transaction with ids only.
- [ ] Registered in `server.ts` and `testing/harness.ts`; int tests cover roles/tenancy/errors.
- [ ] `docs/api.md` updated.

## Common pitfalls

- Registering only in `server.ts` (integration tests then 404).
- Returning 403 to non-members (leaks existence); use the access helper's `NOT_FOUND`.
- Querying outside `withTenant` "just for a lookup".
- Putting request bodies into events/activity/logs.
- Mixing pagination styles: chat uses `before` + `has_more` (message-id cursor); new lists should prefer `pageQuerySchema` + `next_cursor` unless there is a reason to match chat.

## Handoff notes

Record method/path, schemas, permission, error codes, idempotency/rate-limit decisions, event types, and test
results. Use [HANDOFF_TEMPLATE.md](../../handoff/HANDOFF_TEMPLATE.md).
