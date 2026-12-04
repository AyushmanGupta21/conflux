# Tasks: <Feature name>

> Template. Requires approved `requirements.md` and `design.md` in the same spec folder. Execute tasks in order; one task at a time; mark a task done only after its verification actually ran and passed.

- **Status:** Not started | In progress | Verifying | Done
- **Branch:** <feat/…> (TODO: confirm branching convention)

## Legend

`[ ]` not started · `[~]` in progress · `[x]` done and verified · `[!]` blocked (say why)

## Phase 1 — Contracts and persistence

- [ ] **T1 — <title>**
  - Requirements: FR-…, AC-…
  - Depends on: —
  - Files/modules: `packages/db/migrations/NNNN_<name>.sql`, `packages/db/src/schema.ts`
  - Change: <…>
  - Verification: `pnpm db:migrate` on the dev DB; `pnpm --filter @conflux/db test`
  - Tests required: <db int test for RLS: member can, non-member cannot>

- [ ] **T2 — <IPC contract>**
  - Depends on: —
  - Files/modules: `packages/ipc/src/channels.ts`, `packages/ipc/src/__tests__/ipcContracts.test.ts`
  - Verification: `pnpm --filter @conflux/ipc test`, `pnpm typecheck`

## Phase 2 — Services

- [ ] **T3 — <API route>**
  - Depends on: T1
  - Files/modules: `apps/api/src/<feature>/<feature>Routes.ts`, `apps/api/src/server.ts`, `apps/api/src/testing/harness.ts`
  - Verification: `pnpm --filter @conflux/api test:integration` (infra up)
  - Tests required: happy path, VALIDATION_ERROR, non-member NOT_FOUND, idempotent replay, emitted event

- [ ] **T4 — <Rust handler + policy>**
  - Depends on: T2, T3
  - Files/modules: `apps/desktop/src-tauri/src/domains/<domain>/…`, `apps/desktop/src-tauri/src/ipc/policy.rs`
  - Verification: `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`; `node apps/desktop/scripts/check-channel-parity.mjs --strict`
  - Tests required: invalid payload, policy denial, audit written

## Phase 3 — Renderer

- [ ] **T5 — <bridge + store + model>**
  - Depends on: T4
  - Files/modules: `bridge/confluxApi.ts`, `<feature>/<feature>Store.ts`, `<feature>/<feature>Model.ts` (+ tests)
  - Verification: `pnpm --filter @conflux/desktop typecheck`, `pnpm --filter @conflux/desktop test`

- [ ] **T6 — <view>**
  - Depends on: T5
  - Files/modules: `<feature>/<Feature>View.tsx`, `palette/commandRegistry.ts`
  - Verification: all UI states present (normal, loading, empty, error, disabled, success, keyboard/focus, reduced motion)

## Phase 4 — End-to-end and hardening

- [ ] **T7 — <E2E spec>**
  - Depends on: T6
  - Files/modules: `apps/desktop/tests/<name>.e2e.spec.ts`
  - Verification: `pnpm --filter @conflux/desktop build:e2e` then the spec (with `CONFLUX_E2E_BACKEND=1` if it needs the API)
  - Tests required: two humans / two devices, multiple agents, reconnect, authorization

- [ ] **T8 — Docs**
  - Files/modules: the canonical doc(s) in `docs/` that define this behaviour; `docs/project-status.md` if user-visible or a limitation changed

## Requirement coverage

| Requirement / AC | Tasks | Tests |
|---|---|---|
| FR-1 / AC-1 | T1, T3, T5 | <files> |

## Completion checklist

Record the actual result of each item (pass / fail / not run + reason). Do not tick items that were not run.

- [ ] `pnpm typecheck`
- [ ] Unit: `pnpm test` (or the narrower package filters used)
- [ ] Integration: `pnpm test:integration` (infra up, test DB migrated)
- [ ] Rust: `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`
- [ ] E2E: relevant `*.e2e.spec.ts` on a fresh `build:e2e` binary
- [ ] IPC channel parity: `node apps/desktop/scripts/check-channel-parity.mjs --strict`
- [ ] Security: privileged flow walked (validate → authorize → policy → approve → execute → audit → verify); security E2E specs touched by the change re-run; `pnpm scan:secrets`
- [ ] Lint: `pnpm lint` (currently a no-op — TODO: confirm)
- [ ] Accessibility and reduced motion checked for UI changes
- [ ] Docs updated; no `TODO: confirm` left unresolved without an owner
- [ ] Handoff written if anything remains (`.kiro/handoff/HANDOFF_TEMPLATE.md`)
