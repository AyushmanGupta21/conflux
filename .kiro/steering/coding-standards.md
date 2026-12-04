---
inclusion: always
---

# CONFLUX — Coding Standards

Applies to all TypeScript and Rust in the repo. Area-specific rules: [frontend-standards.md](frontend-standards.md), [api-conventions.md](api-conventions.md), [testing-standards.md](testing-standards.md), [security.md](security.md). Commit/branch rules: [git-workflow.md](git-workflow.md).

## Before writing code

Inspect first (CLAUDE.md §2): search for existing types, components, stores, channels, routes, error codes and tokens. Never invent an API shape, DB model, IPC channel, design token or security exception the repo already defines. Plan the smallest complete change that connects every affected layer.

## Naming

- TS: `camelCase` functions/vars, `PascalCase` types/components, `SCREAMING_SNAKE_CASE` exported limits (e.g. `MAX_CHAT_MESSAGE`, `CLAIM_TTL_MS`).
- Rust: `snake_case` fns/modules, `PascalCase` types, `SCREAMING_SNAKE_CASE` consts.
- Wire formats: API JSON is `snake_case` (`message_id`, `created_at`); IPC payloads are `camelCase` (`projectId`). Do not mix within one boundary.
- File naming per [structure.md](structure.md).

## Organisation

- Keep side-effect-free logic in `*Model.ts` (renderer) or plain functions (API/Rust) so it is unit-testable without I/O.
- One route module per API feature; one Rust domain module per IPC domain; stores own I/O, components render.
- Export named limits/constants and reuse them in tests instead of repeating magic numbers.

## Formatting

- `.prettierrc`: semicolons, double quotes, 2-space indent, `trailingComma: "all"`, `printWidth: 100`, `arrowParens: "always"`, LF.
- Prettier/ESLint are not declared dependencies and `pnpm lint` runs nothing, so formatting is not enforced and existing files contain longer lines. Match the surrounding file; do not reformat untouched code. Enforcement: TODO: confirm.
- Rust: standard `rustfmt` style. Enforcement in CI: TODO: confirm.

## Type safety

- TS is `strict` with `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`. Handle `undefined` from index access; do not add `!` or `as` to silence it.
- No `any`. Use `unknown` at boundaries and parse with zod.
- Boundary types come from the contract: `IpcRequest<"x:y">` / `IpcResponse<"x:y">` from `@conflux/ipc`; Drizzle `$inferSelect`; zod `z.infer`.
- Rust request structs deserialize strictly (unknown fields rejected by the registry); validate ranges/ids in the handler.

## Error handling

| Layer | Pattern |
|---|---|
| Renderer | Every bridge call returns `IpcResult<T>`; branch on `result.ok`, show `result.error.message` in an error state/toast. Bridge calls never throw. |
| Rust IPC | Return `Result<_, IpcError>` (`src-tauri/src/error.rs`): `IpcError::invalid / unauthorized / not_found / conflict / internal`. Codes mirror `IpcErrorCode` in `packages/ipc/src/result.ts`. Messages must be safe to display — no paths, stack traces or secrets. `From<rusqlite::Error>` already logs and returns a generic message. |
| API | `throw new ApiError(code, message?, details?)` (`apps/api/src/errors.ts`); the error handler plugin maps code → status. Clients branch on `code`, never on `message`. |

Never swallow errors silently; if a failure is intentionally ignored, say why in a comment.

## Logging

- API: Fastify's logger (`request.log` / `app.log`); every request carries `request_id` and `trace_id`. The logger redacts authorization/cookie/idempotency-key headers and token/password fields (`apps/api/src/app.ts`) — extend that list rather than logging around it.
- Rust: the `log` crate (`log::info!/warn!/error!`) via `env_logger`.
- Never log credentials, tokens, API keys, chat bodies, file contents or model prompts. Redact with `services/redact.rs` before anything leaves the device.

## Documentation expectations

- Doc comments explain *why* and the invariant (see `chatRoutes.ts`, `ipc/mod.rs` for the house style), not what the next line does.
- When behaviour changes, update the canonical doc in `docs/` that defines it (and `docs/project-status.md` for user-visible features/limitations). Do not create new top-level docs unless asked.

## Dependencies

Do not add a dependency without a concrete reason that existing libraries cannot meet (agents.md §3). Prefer composition of what is already installed. Version ranges follow the existing package style. Do not touch lockfiles unless the change is the dependency change itself.

## Safe changes

- Keep diffs focused; do not rewrite unrelated code or rename for taste.
- Preserve every `id`, `data-testid`, `role`, `aria-*` and asserted literal text — E2E specs depend on them.
- Contract changes (IPC schema, API envelope, SQL) are additive where possible; update all consumers in the same change.
- Never delete unknown files; inspect before any destructive operation.
- Do not leave temporary hacks undocumented. Never disable a test (especially a security test) to get green.
- Finish with the checks in [testing-standards.md](testing-standards.md) and report what was and was not run.
