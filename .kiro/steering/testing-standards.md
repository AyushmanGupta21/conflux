---
inclusion: fileMatch
fileMatchPattern: ["**/*.test.ts", "**/*.test.tsx", "**/*.spec.ts", "apps/desktop/tests/**/*.ts"]
---

# CONFLUX — Testing Standards

Rule from [CLAUDE.md §8](../../CLAUDE.md): run the narrowest relevant checks, then broader ones; never claim a test ran when it did not; never disable or weaken a test (least of all a security test) to get green. Setup and commands: [docs/guides/01-developer-setup.md §5](../../docs/guides/01-developer-setup.md).

## Existing infrastructure

| Layer | Tool / location | Naming | Command |
|---|---|---|---|
| Renderer logic | Vitest, `environment: "node"` (`apps/desktop/vitest.config.ts`) | colocated `*.test.ts` under `src/` | `pnpm --filter @conflux/desktop test` |
| API unit | Vitest | `*.unit.test.ts` (the script filters on `unit.test`) | `pnpm --filter @conflux/api test` |
| API / DB integration | Vitest, real Postgres, files run serially | `*.int.test.ts` (filter `int.test`) | `pnpm test:integration` (needs `pnpm infra:up` + migrated test DB; URLs per [docs/ops/env-reference.md](../../docs/ops/env-reference.md)) |
| Packages | Vitest (`ipc`, `permissions`, `config`, `agent-sdk`, `tool-sdk`, `db`) | `*.test.ts` / `__tests__/` | `pnpm --filter <pkg> test` |
| Rust core | `cargo test` | `#[cfg(test)] mod tests` or sibling `tests.rs` | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` |
| E2E | Playwright ^1.49 against the built Tauri exe, 1 worker | `apps/desktop/tests/<name>.e2e.spec.ts` | `pnpm --filter @conflux/desktop build:e2e` then `pnpm test:e2e` |
| IPC parity | script | — | `node apps/desktop/scripts/check-channel-parity.mjs --strict` |
| Release smoke | `apps/desktop/scripts/smoke-release.mjs` | — | run by `release.yml` |

Notes:

- API tests named `*.test.ts` without `unit`/`int` are **not** run by either script.
- Vitest's include is `*.test.ts` only, node environment: there is no DOM/component test setup. Test UI behaviour through pure `*Model.ts` functions and stores, and through E2E.
- `ci.yml` runs: desktop typecheck + vitest + `cargo test` + parity (Windows); config/db/permissions/api unit + integration (Ubuntu with Postgres, Keycloak, NATS); E2E on the built app. Package tests for `ipc`, `agent-sdk`, `tool-sdk` are not in `ci.yml` — run them locally when touched.
- E2E env: `CONFLUX_E2E_EXE` overrides the binary path; `CONFLUX_E2E_BACKEND=1` enables backend specs (they start the API via `tests/helpers/backend.ts`; infra must be up and migrated); `CONFLUX_E2E_API_URL` reuses a running API. From a VS Code terminal, unset `ELECTRON_RUN_AS_NODE` before Playwright or launches fail.

## Patterns to follow

- **Store tests:** stub `globalThis.window = { conflux: { <domain>: { method: vi.fn(...) } } }` returning `IpcResult` shapes, then `await import("./featureStore")` (see `agent/agentStore.test.ts`).
- **API integration:** build the app via `src/testing/harness.ts` (new routes must be registered there); assert envelope shape, status, error `code`, and tenant isolation (a non-member gets `NOT_FOUND`).
- **E2E:** `launchApp()` from `tests/helpers/launchApp.ts` with a temp user-data dir; select by `data-testid`/role; clean up temp dirs (`helpers/tempCleanup.ts`). Two-person/two-device scenarios use two launched apps against one backend (see `teamChatInvites.e2e.spec.ts`, `multiplayerCrdt.e2e.spec.ts`).
- **Fixtures:** reuse `apps/desktop/tests/fixtures/` (fake model provider, fake Git provider, mock WebSocket server, temp workspace) rather than calling real providers. When a real model is needed, prefer free options (Groq, NVIDIA NIM, OpenRouter `:free`, local Ollama; see `freeModels.e2e.spec.ts`) over paid ones; keys come only from env or in-app settings, never from files in the repo.
- Prefer exported limits (`MAX_CHAT_MESSAGE`) over literals; assert error `code`, not message text, unless the UI text itself is the requirement.

## What a change must test (recommended minimum)

| Change | Tests |
|---|---|
| Pure logic / model | Unit tests for normal, boundary and invalid input |
| Store | Success, `ok: false` error path, loading flags, event-triggered refetch |
| API route | Integration: happy path, validation error, unauthorized, non-member, idempotent replay, rate limit / conflict where relevant, emitted event |
| IPC channel | Contract test in `packages/ipc/src/__tests__`, Rust handler test, parity check |
| Rust privileged action | Policy denial, path escape / injection attempts, audit record written |
| Collaborative feature | Two humans, multiple agents, reconnect, ordering, authorization, conflicts |
| Desktop/native | Restart, offline/reconnect, filesystem behaviour, process cleanup, Windows packaging implications |
| UI | Every state (see [frontend-standards.md](frontend-standards.md)); keyboard path; reduced motion; [accessibility.md](accessibility.md) |

## Security tests

`localSecurity`, `security`, `securityAudit`, `policy`, `authorization` E2E specs and Rust security modules guard boundaries. A failing security test is a defect in the change, never in the test. See [security.md](security.md).

## Flakiness

Fix the cause (await a condition with `expect.poll` / locator assertions, isolate state) rather than adding sleeps or retries. Document any test that cannot run in a given environment and say so in the report.
