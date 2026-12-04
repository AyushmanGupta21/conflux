---
name: error-handling-and-logging
description: Apply CONFLUX's error and logging contracts across all layers - API `ApiError(code, message, details?)` with the stable code-to-HTTP map and `{ error, request_id }` bodies, the Rust `IpcError` / `IpcResult` that never throws across the bridge, the renderer's `IpcResult {ok,data}|{ok:false,error}` handling, Fastify logger redaction with request_id/trace_id, env_logger in the Rust core, and secret redaction before anything leaves the device. Use when adding an error path, a new error code, a log line, or when an error message could leak paths, stacks or secrets.
---

# Error handling and logging

## Purpose

Errors in CONFLUX are part of the contract: clients branch on a stable `code`, never on `message`, and no raw error, stack, path or secret crosses a process or network boundary. Logs are for operators and must never contain credentials.

## When to use

- Adding a failure path to an API route, an IPC handler, or a renderer flow.
- Introducing a new error code (API or IPC).
- Adding `log::*` calls in Rust or `request.log.*` in the API.
- Reviewing code that formats an error with `to_string()` / `e.message` into a user-visible string.

## Inputs needed

- The failure modes of the change and who sees each one (end user, renderer, API client, operator).
- [API conventions](../../steering/api-conventions.md), [security steering](../../steering/security.md), [docs/api.md](../../../docs/api.md) (error codes section), [docs/guides/03-ipc-guide.md](../../../docs/guides/03-ipc-guide.md).

## Step-by-step procedure

1. **API (Fastify)**
   - Throw `new ApiError(code, message?, details?)` from [apps/api/src/errors.ts](../../../apps/api/src/errors.ts). Omit `message` to use the default safe message for the code.
   - The central handler [plugins/errorHandler.ts](../../../apps/api/src/plugins/errorHandler.ts) maps `ApiError` to its status, zod failures to `400 VALIDATION_ERROR` with `details.issues`, and anything unexpected to `500 SERVER_UNAVAILABLE` after `request.log.error({ err, trace_id }, "unhandled error")`. Do not add per-route `try/catch` that re-shapes errors.
   - A new code requires adding it to `API_ERROR_CODES`, `HTTP_STATUS_FOR_CODE` and `DEFAULT_MESSAGES`, plus docs/api.md. Prefer an existing code.
   - `details` is client-visible: put only safe, structured data there (ids, limits, `retry_after_ms`).
2. **Rust core (IPC)**
   - Return `IpcResult<T>`; build errors with `IpcError::invalid | unauthorized | not_found | conflict | internal` from [error.rs](../../../apps/desktop/src-tauri/src/error.rs). Codes mirror `IpcErrorCode` in [packages/ipc/src/result.ts](../../../packages/ipc/src/result.ts).
   - Existing `From` impls already log and sanitise: `rusqlite::Error` logs and returns "A local database operation failed."; `io::ErrorKind::NotFound`/`PermissionDenied` become safe messages. Note that `anyhow`, `serde_json` and other `io` errors still pass `to_string()` through as `INTERNAL_ERROR`: when the text could contain a path, a URL with credentials or remote content, map it explicitly instead.
   - Adding an IPC code means changing both `IpcErrorCode` (TS) and `IpcError` constructors (Rust), then running the parity and contract tests.
3. **Renderer**
   - Call through `apps/desktop/src/renderer/src/bridge/confluxApi.ts`; branch on `result.ok` and `error.code`. Show a human message and an error state; never render a raw object.
4. **Logging**
   - API: use `request.log` (carries the request id). The logger redacts `authorization`, `cookie`, `idempotency-key`, `*.access_token`, `*.refresh_token`, `*.code_verifier`, `*.client_secret`, `*.password`, `*.pass`, `*.token` (see `apps/api/src/app.ts`). Extend that list for any new secret-bearing field; never log request bodies of auth routes or chat text.
   - Rust: `log::{error,warn,info,debug}`; `env_logger` is initialised in `src-tauri/src/lib.rs` with default filter `info` (override with `RUST_LOG`).
   - Anything leaving the machine or reaching a log/audit/model context goes through [services/redact.rs](../../../apps/desktop/src-tauri/src/services/redact.rs) (`redact`, `sanitize_json`, `has_secrets`). `audit.rs` already redacts metadata before storing.
5. **Test** the error path, not just the happy path (see Checklist).

## Project-specific conventions

- Error body shape: `{ error: { code, message, details }, request_id }`. Success envelope: `{ data, request_id, trace_id, next_cursor?, meta? }` via `ok()` in `apps/api/src/envelope.ts`.
- Non-members of a project get `404 NOT_FOUND`, never `403`.
- Rate limiting answers `429 RATE_LIMITED` with `details.retry_after_ms`.
- IPC handlers never throw across the boundary; raw errors lose their prototype and can leak stacks/paths.
- Messages are user-facing English sentences ("Sign in to continue."), not internal jargon.

## Examples

Real pattern (`apps/api/src/chat/chatRoutes.ts`): permission failure is delegated to `requireProjectAccess(tx, tenant, projectId, "chat.write")`, which throws the appropriate `ApiError`; the route itself only returns `ok(request, reply, result.body, { status: result.status })`.

Illustrative Rust mapping that avoids leaking a path:

```rust
std::fs::read_to_string(&p).map_err(|e| {
    log::warn!("snapshot read failed: {}", e.kind());
    IpcError::internal("Could not read the project snapshot.")
})?;
```

## Checklist

- [ ] Uses an existing code where one fits; any new code added to every map + docs.
- [ ] No stack, absolute path, token, connection string or remote content in `message`/`details`.
- [ ] Unit/integration test asserts `statusCode` and `error.code` (API) or `{ ok: false, error.code }` (IPC).
- [ ] Renderer shows an error state with a retry or explanation; keyboard reachable.
- [ ] New log lines carry ids (request, project, run), never secrets or chat bodies.
- [ ] `pnpm typecheck`, relevant `pnpm test` / `cargo test` run and reported truthfully.

## Common pitfalls

- `IpcError::internal(e.to_string())` on an error that embeds a user path or URL.
- Catching an `ApiError` and re-throwing a generic `Error` (turns a 4xx into a 500).
- Logging `request.body` for debugging and forgetting to remove it.
- Branching on `error.message` in the renderer or tests.
- Writing a secret-detection regex in a new place instead of extending `redact.rs` (and `scripts/scan-secrets.mjs` for the repository scanner).

## Handoff notes

If a change adds error codes, list them under Technical Decisions in the [handoff template](../../handoff/HANDOFF_TEMPLATE.md) and point `docs-writer` at `docs/api.md`. Suspected leaks go to `security-auditor` ([security-review](../security-review/SKILL.md)).
