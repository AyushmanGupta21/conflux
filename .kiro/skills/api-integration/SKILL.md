---
name: api-integration
description: Wires a CONFLUX feature end to end across process and network boundaries — React renderer store → bridge/confluxApi.ts (window.conflux.*) → typed IPC channel in packages/ipc (zod schemas, IpcResult) → Rust handler in apps/desktop/src-tauri (Registry, strict serde, policy, TeamClient) → REST API in apps/api → realtime event back to the renderer. Covers adding a channel, its contract test, channel parity, error mapping, and push events. Use when the renderer needs data or an action from the native core or the server, or when adding/changing any IPC channel or event.
---

# API integration (renderer → bridge → IPC → Rust → REST)

## Purpose

The renderer is untrusted and never talks to the network, filesystem or tokens directly. Every
capability is a named IPC channel validated on both sides, handled in Rust, and (for team/cloud
features) forwarded to the API with the signed-in session held only in Rust. This skill wires all
layers so nothing works "only in one layer".

## When to use

- A renderer feature needs server data or a privileged/native action.
- Adding, changing or removing an IPC channel or push event.
- Debugging an `INVALID_PAYLOAD`/`UNAUTHORIZED`/`INTERNAL_ERROR` result or a missing live update.

## Inputs needed

- The API route (method, path, body/query, response, error codes) — design it first with `api-design`.
- Channel name `domain:action` (camelCase action, e.g. `team:listChat`) and event name if any (`team:chatChanged`).
- Required permission (desktop policy) and project/server permission (`@conflux/permissions`).
- Size limits and id formats for every field.

## Step-by-step procedure

Worked reference: team chat — `apps/api/src/chat/chatRoutes.ts` ⇄
`apps/desktop/src-tauri/src/domains/team/chat.rs` ⇄ `packages/ipc/src/channels.ts` (`team:listChat`, `team:sendChat`)
⇄ `bridge/confluxApi.ts` ⇄ `chat/chatStore.ts`.

1. **API route exists and is tested** (`api-design`). Note it returns snake_case JSON in `{ data, request_id, … }`.
2. **Rust client method** (e.g. on `TeamClient` in `domains/team/`): build the path, call
   `self.ok_data("GET" | "POST", suffix, body)`; validate ids with `valid_id(value, "cht_")`; clamp limits;
   parse into typed structs (`#[serde(rename_all = "camelCase")]` with `alias = "snake_name"`), cap lists
   (`MAX_ROWS`), strip control chars/length-limit text (`clean_text`), and redact anything people or models
   wrote before sending (`services::redact`). POSTs get an `idempotency-key` header in the client.
3. **Rust handler:** request struct with `#[serde(rename_all = "camelCase", deny_unknown_fields)]`; register
   `r.add("team:listChat", |ctx: Ctx, req: ListRequest| async move { … })` in the domain's `register()` (called
   from `domains::register_all`). Re-validate inputs; return `IpcError::invalid|unauthorized|not_found|conflict|internal`.
   Map API rejections to safe messages (see `write_error` in `domains/team/mod.rs`). If the channel is
   privileged, add it to `required_permission` in `src-tauri/src/ipc/policy.rs` and its tests.
4. **IPC contract** in [packages/ipc/src/channels.ts](../../../packages/ipc/src/channels.ts): add
   `"domain:action": { request: z.object({...}).strict(), response: z.object({...}) }` with the same limits/regexes;
   push events go in `packages/ipc/src/events.ts` as `{ payload: z.object({...}) }`.
5. **Bridge** in [bridge/confluxApi.ts](../../../apps/desktop/src/renderer/src/bridge/confluxApi.ts): one fixed method per
   channel, `(request: IpcRequest<"x:y">): Promise<IpcResult<IpcResponse<"x:y">>> => invokeIpc("x:y", request)`;
   events as `onX(callback)` that `safeParse` the payload against `ipcEvents[...]` and return `listenIpc(...)`'s unsubscribe.
   There is no generic invoke escape hatch — don't add one.
6. **Contract test** in `packages/ipc/src/__tests__/ipcContracts.test.ts` (accepts valid, rejects unknown keys /
   bad ids / over-limit). Run `pnpm --filter @conflux/ipc test`.
7. **Parity:** build the app (`pnpm --filter @conflux/desktop build:e2e` or a cargo debug build), then
   `node apps/desktop/scripts/check-channel-parity.mjs --strict` — it compares `ipcChannels` with the binary's
   `--list-channels` and fails on missing/extra channels.
8. **Store + UI** call the bridge and branch on `r.ok` (`frontend-state-management`).
9. **Realtime path** (if live): API `queueEvent(tx, { type: "chat.message", payload: { ids only } })` → outbox → NATS →
   realtime gateway → desktop cloud domain (`domains/cloud/mod.rs` `apply_events`) emits a minimal wake payload
   (`{ projectId }`) → renderer re-fetches through the channel. Never push message bodies or secrets in events.
10. **Tests:** Rust unit tests next to the handler (`#[cfg(test)] mod tests`, run with
    `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`), IPC contract test, store test with mocked bridge,
    API integration test, and a backend E2E (`frontend-testing`).

## Project-specific conventions

- Results are `IpcResult<T>`: `{ ok: true, data } | { ok: false, error: { code, message } }`, codes
  `INVALID_PAYLOAD | UNAUTHORIZED | NOT_FOUND | CONFLICT | INTERNAL_ERROR`. Handlers never throw raw errors across.
- Casing: API snake_case → Rust structs → renderer camelCase. The renderer never sees snake_case server fields.
- Server data is untrusted in Rust too (validate, cap, clean). Teammate text is never handed to an agent/model.
- Access tokens live in the Rust auth service; they never appear in IPC payloads, events, logs or URLs.
- `docs/guides/03-ipc-guide.md` still describes the former Electron `ipcMain`/preload mechanics; the Tauri
  registry in `src-tauri/src/ipc/mod.rs` is the current implementation.
- Steering: [api-conventions](../../steering/api-conventions.md), [security](../../steering/security.md),
  [tech](../../steering/tech.md), [testing-standards](../../steering/testing-standards.md).

## Examples

Real IPC schema (from `channels.ts`):

```ts
"team:sendChat": {
  request: z.object({ projectId: cloudProjectIdSchema, text: z.string().trim().min(1).max(4000) }).strict(),
  response: z.object({ message: teamChatMessageSchema }),
},
```

Real Rust handler (from `domains/team/chat.rs`):

```rust
r.add("team:sendChat", |ctx: Ctx, req: SendRequest| async move {
    let client = team_client_for(&ctx, &req.project_id)?;
    if req.text.trim().is_empty() || req.text.chars().count() > MAX_CHAT_MESSAGE {
        return Err(IpcError::invalid(format!("Write a message of 1 to {MAX_CHAT_MESSAGE} characters.")));
    }
    let message = client.send_chat(&req.text).await.map_err(write_error)?;
    Ok(SendResponse { message })
});
```

## Checklist

- [ ] API route + integration test exist.
- [ ] Rust client validates ids, caps lists, cleans text, redacts outgoing human/model text.
- [ ] Handler registered with strict request struct; policy mapping added if privileged.
- [ ] zod request `.strict()` + response schema; limits identical to Rust and API.
- [ ] Bridge method (and `onX` event with `safeParse`) added; no generic invoke.
- [ ] Contract test, Rust tests, store test pass; parity `--strict` passes.
- [ ] Events carry ids only; renderer re-fetches.

## Common pitfalls

- Adding the zod schema but forgetting the Rust registration (parity check fails; call returns unknown channel).
- Renderer-only validation; Rust request structs without `deny_unknown_fields`.
- Leaking server error text that contains internals instead of mapping to a safe message.
- Sending full objects in events, bypassing the member's own access check on re-fetch.

## Handoff notes

List channel/event names, files per layer, limits, permission mapping, and every test/parity command
with results. Use [HANDOFF_TEMPLATE.md](../../handoff/HANDOFF_TEMPLATE.md) per
[handoff-protocol](../../steering/handoff-protocol.md).
