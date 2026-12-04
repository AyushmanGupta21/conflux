# Design: <Feature name>

> Template. Requires an approved `requirements.md` in the same folder. Every contract below must either reference an existing definition (file + symbol) or be marked **new**. Unknowns are `TODO: confirm`.

- **Requirements:** `requirements.md` (same spec folder)
- **Status:** Draft | In review | Approved
- **Steering applied:** `.kiro/steering/security.md`, `api-conventions.md`, `frontend-standards.md`, `testing-standards.md`, `performance.md`

## 1. Architecture overview

Trace the feature through every layer. Write "no change" explicitly where a layer is untouched.

| Layer | Location | Change |
|---|---|---|
| UI | `apps/desktop/src/renderer/src/<feature>/…View.tsx`, `components/ui/*` | <…> |
| State | `<feature>Store.ts` / `<feature>Model.ts` | <…> |
| IPC | `packages/ipc/src/channels.ts` / `events.ts`, `bridge/confluxApi.ts` | <…> |
| Desktop domain service | `apps/desktop/src-tauri/src/domains/<domain>/`, `ipc/policy.rs`, `services/*` | <…> |
| Local persistence | `apps/desktop/src-tauri/migrations/NNNN_*.sql` | <…> |
| API | `apps/api/src/<feature>/<feature>Routes.ts` (+ `server.ts`, `testing/harness.ts`) | <…> |
| Server persistence | `packages/db/src/schema.ts`, `packages/db/migrations/NNNN_*.sql` (+ RLS) | <…> |
| Realtime / events | `queueEvent` type `<domain.event>` → NATS → `realtime/realtimeServer.ts` → IPC event | <…> |
| Agent / context / verification | `domains/agent`, `domains/context`, `domains/verification`, claims | <…> |
| Audit / telemetry | `services/audit.rs`, server activity items | <…> |
| Tests | see §10 | <…> |

```text
<sequence: Component → store → window.conflux.x.y → Rust handler → API → tx → event → other device>
```

## 2. Key decisions

| ID | Decision | Rationale | Requirement |
|---|---|---|---|
| D-1 | <…> | <…> | FR-… |

## 3. Components and modules

- **New:** <files, responsibility>
- **Changed:** <files, what and why>
- **Reused:** <existing primitives/stores/services>

## 4. Data models

- Server tables / columns (Drizzle + SQL), id prefix (`packages/db/src/ids.ts`), indexes, RLS policy, retention.
- Local SQLite tables.
- Migration numbers: next free `NNNN` in each migrations folder. Migrations are additive; never edit applied ones.

## 5. Contracts

### IPC

```ts
"<domain>:<action>": {
  request: z.object({ /* camelCase, bounded, .strict() */ }).strict(),
  response: z.object({ /* … */ }),
}
```

Errors (`IpcResult`): `INVALID_PAYLOAD | UNAUTHORIZED | NOT_FOUND | CONFLICT | INTERNAL_ERROR` — list which occur and when. Desktop policy permission: <…>.

### HTTP API

`<METHOD> /api/v1/<path>` — permission `<name>`; idempotency `<required|optional|n/a>`; body/query zod schema.

```json
{ "data": { "…": "snake_case" }, "request_id": "…", "trace_id": "…" }
```

Error codes (`ApiError`) and when: <NOT_FOUND for non-members, VALIDATION_ERROR, CONFLICT, RATE_LIMITED, …>.

### Events

Domain event `<domain.event>` payload (ids only) and the IPC event the renderer receives.

## 6. Data flow

<Happy path, then: offline → reconnect, two humans + multiple agents concurrently, late joiner, restart.>

## 7. Security

Walk the privileged flow: **validate → authorize → policy → approve (when required) → execute → audit → verify**.

- Untrusted inputs and their containment (paths, shell, model/tool output, teammate content, URLs).
- Secrets: storage, redaction, logging exclusions.
- Tenant isolation: RLS and `withTenant` coverage.
- Threats considered (reference `docs/threat-model.md`) and residual risk.

## 8. Error handling

| Failure | Where detected | Code | User-visible state | Recovery |
|---|---|---|---|---|
| <…> | <…> | <…> | <error state copy> | <retry / refetch / approval> |

## 9. Performance

Expected volumes, hot paths, indexes, pagination, virtualization, event fan-out, budgets and how they will be measured (see `.kiro/steering/performance.md`).

## 10. Testing strategy

| Requirement / AC | Unit | Integration | Rust | E2E | Manual |
|---|---|---|---|---|---|
| AC-1 | <file> | <file> | <module> | <spec> | <steps> |

Include: authorization negatives, idempotent replay, two-device scenario, reconnect, reduced motion, IPC contract test, channel parity.

## 11. Alternatives considered

| Option | Why not chosen |
|---|---|
| <…> | <…> |

## 12. Open questions

- TODO: confirm <…>
