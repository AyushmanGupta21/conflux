---
name: writing-unit-tests
description: Write fast, deterministic unit and integration tests for CONFLUX using the repo's real setups - Vitest for renderer models (colocated *.test.ts, node environment), packages (ipc contract tests, permissions, config), API/DB unit tests (*.unit.test.ts) and Postgres integration tests (*.int.test.ts with the createHarness helper against conflux_test), and Rust #[cfg(test)] / domain tests.rs via cargo test. Use when adding or changing logic in any package and you need tests at the lowest effective layer.
---

# Writing unit tests

## Purpose

Prove each requirement at the lowest layer that can show it, with tests that are deterministic, isolated and fast. Follow [testing standards](../../steering/testing-standards.md). End-to-end flows belong to [writing-e2e-tests](../writing-e2e-tests/SKILL.md).

## When to use

- New or changed logic in a renderer model/store, a package, an API route/service, a DB helper or a Rust service/domain.
- A bug fix (write the failing test first).
- A contract change in `packages/ipc` (schemas, result helpers).

## Inputs needed

- The requirement or bug, ideally as EARS acceptance criteria from `.kiro/specs/<feature>/requirements.md`.
- The module under test and its existing tests (search before creating new files).

## Step-by-step procedure

1. **Choose the layer and file name**:
   | Code | File | Runner |
   |---|---|---|
   | Renderer model/store | colocated `foo.test.ts` under `apps/desktop/src/renderer/src/...` | `pnpm --filter @conflux/desktop test` |
   | IPC contract | `packages/ipc/src/__tests__/*.test.ts` | `pnpm --filter @conflux/ipc test` |
   | Other packages | per package (`vitest run`) | `pnpm --filter @conflux/<pkg> test` |
   | API / DB pure logic | `*.unit.test.ts` | `pnpm --filter @conflux/api test` (runs `vitest run unit.test`) |
   | API / DB with Postgres | `*.int.test.ts` | `pnpm infra:up` then `pnpm test:integration` |
   | Rust | `#[cfg(test)] mod tests` or `domains/<d>/tests.rs` | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` |
2. **Write the cases**: happy path, each validation failure, authorization failure, boundary values (limits exported as constants, e.g. `MAX_CHAT_MESSAGE`), and the regression case for a bug.
3. **Keep tests deterministic**: fixed timestamps (`Date.parse("2026-12-04T10:00:00Z")` style), generated ids with fixed shapes, no real network (Rust auth tests use a local `StubServer` from `domains/auth/testing.rs`), no wall-clock sleeps.
4. **Integration tests**: `createHarness()` from [harness.ts](../../../apps/api/src/testing/harness.ts) resets `conflux_test`, applies migrations and builds the real app with RLS. Use `h.signUp(name)` for users, `h.addMember(by, projectId, user, role)` for membership (invite then accept), `h.app.inject(...)` for requests, `idemKey()` for idempotent POSTs, and `h.close()` in `afterAll`. Use `TEST_OWNER_URL` only to assert storage details the app role cannot see.
5. **Assert contracts, not prose**: status code + `error.code` for API; `{ ok: false, error: { code } }` for IPC; never assert on human message text unless the message is the requirement.
6. **Run** the narrow file, then the package suite; report exactly what ran.

## Project-specific conventions

- The API `test` script filters by filename (`vitest run unit.test`); an API test not named `*.unit.test.ts` or `*.int.test.ts` will not run in CI.
- Renderer Vitest config (`apps/desktop/vitest.config.ts`) uses `environment: "node"` and includes `src/**/*.test.ts` and `tests/**/*.test.ts` only; `.test.tsx` files are not collected. Put logic in pure modules and test those; UI rendering is covered by E2E.
- Integration tests must never point at a live/production database. `resetTestDatabase` refuses any URL not ending in `/conflux_test`; overrides go through `CONFLUX_TEST_DATABASE_URL` / `CONFLUX_TEST_DATABASE_OWNER_URL` only.
- CI backend job runs unit tests for `@conflux/config`, `@conflux/db`, `@conflux/permissions`, `@conflux/api` and integration tests for db/api; desktop job runs renderer tests and `cargo test` on Windows.
- Test secrets must be obviously fake. `scripts/scan-secrets.mjs` only exempts a fixed set of placeholder literals used by Rust redaction tests.

## Examples

Real pattern (`apps/api/src/chat/chat.int.test.ts`):

```ts
beforeAll(async () => {
  h = await createHarness();
  alice = await h.signUp("Alice");
  // ... create project with idemKey(), then h.addMember(alice, projectId, bob, "developer")
});
afterAll(async () => { await h?.close(); });
```

Real pattern (`apps/api/src/auth/auth.unit.test.ts`): `createTokenSigner({ audience: "conflux-api", ttlSeconds: 900 })` then sign/verify round-trip, no database.

Illustrative Rust case:

```rust
#[test]
fn redacts_bearer_header() {
    assert!(!redact("Authorization: Bearer abcdefghijklmnopqrstuv").contains("abcdefghijklmnopqrstuv"));
}
```

## Checklist

- [ ] Each acceptance criterion has at least one test; bug fix has a regression test seen failing first.
- [ ] Negative paths: validation, auth (no token, other org -> 404, insufficient role), limits.
- [ ] File naming matches the runner's filter; test is actually collected.
- [ ] No network, sleeps, real secrets, or shared mutable state between tests.
- [ ] Integration tests use the harness and `conflux_test` only.
- [ ] Ran the narrow test and the package suite; results reported truthfully.

## Common pitfalls

- Naming an API test `foo.test.ts` (never runs).
- Writing a `.test.tsx` component test in the desktop app (not collected).
- Asserting on error message wording instead of `code`.
- Forgetting `idempotency-key` on creating POSTs that require it.
- Parallel integration runs: root `test:integration` runs with `--concurrency=1` because packages share one database.

## Handoff notes

In the [handoff](../../handoff/HANDOFF_TEMPLATE.md) "Tests and Verification" section, list each command, pass/fail counts, and anything not run (e.g. integration skipped because infra was down). Gaps go to `test-engineer`.
