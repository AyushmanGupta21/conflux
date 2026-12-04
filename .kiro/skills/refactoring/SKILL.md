---
name: refactoring
description: Restructure CONFLUX code without changing behaviour - TypeScript (renderer, packages, API) and Rust (Tauri core) - while preserving the typed IPC contract, API envelopes, database schema and security boundaries, keeping diffs focused and proven by existing tests. Use when extracting modules, renaming, removing duplication, splitting large files (for example the bridge or a domain service), or simplifying a flow before a feature.
---

# Refactoring

## Purpose

Improve structure while keeping observable behaviour identical. In CONFLUX "observable" includes the IPC channel names and zod shapes, Rust serde shapes, API URLs/envelopes/error codes, event payloads, DB schema, audit records and UI test ids used by E2E specs.

## When to use

- A file or function is too large to change safely.
- The same logic exists in several places (prefer the existing abstraction; see [coding standards](../../steering/coding-standards.md)).
- Preparing a seam for an upcoming feature (do the refactor as its own change first).

Do not use this skill to sneak in behaviour changes, dependency upgrades ([dependency-upgrade](../dependency-upgrade/SKILL.md)) or formatting sweeps.

## Inputs needed

- The target code and the reason for the refactor.
- The tests that currently cover it (find them before editing: colocated `*.test.ts`, `*.unit.test.ts`, `*.int.test.ts`, Rust `tests.rs` / `#[cfg(test)]`, E2E specs referencing affected `data-testid`s).
- [structure steering](../../steering/structure.md) for where code belongs.

## Step-by-step procedure

1. **Establish a baseline**: run the covering tests and record results. If coverage is thin, add characterisation tests first (they must pass before the refactor).
2. **List the invariants** you must not change (channel names, zod schemas in `packages/ipc`, `IpcError` codes, API routes and `ApiError` codes, SQL schema, event names, `data-testid`s).
3. **Search for all usages** (Grep for the symbol across `apps/` and `packages/`; for IPC also check `apps/desktop/src-tauri/src/ipc` and `packages/ipc/src/__tests__`).
4. **Make small, mechanical steps**; rerun the narrow tests after each.
5. **Keep boundaries**: renderer code stays behind `bridge/confluxApi.ts`; no Node/Tauri plugin access added to the renderer; Rust services stay under `services/`, feature logic under `domains/<domain>/`; API features stay in `apps/api/src/<feature>/`.
6. **Run the full relevant set**: `pnpm typecheck`; `pnpm --filter <pkg> test`; `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` for Rust; parity script if anything under IPC moved; affected E2E specs if UI structure moved.
7. **Review your own diff** for accidental behaviour changes and lockfile changes ([code-review](../code-review/SKILL.md)).

## Project-specific conventions

- Rust is edition 2024; errors cross the bridge only as `IpcError` (see [error-handling-and-logging](../error-handling-and-logging/SKILL.md)).
- Rust domain tests live in `domains/<domain>/tests.rs` (wired with `mod tests;`) or inline `#[cfg(test)]` modules; move tests with the code.
- Renderer unit tests are colocated `*.test.ts` and run in a `node` environment (`apps/desktop/vitest.config.ts` includes `src/**/*.test.ts` only), so pure model modules (e.g. `chatModel.ts`) are the easiest refactor targets to cover.
- API route modules export constants used by tests (e.g. `MAX_CHAT_MESSAGE` imported by `chat.int.test.ts`); keep exported names stable or update tests in the same change.
- Keep commits focused: one refactor per commit, type `refactor` ([git-commit-and-pr](../git-commit-and-pr/SKILL.md)).

## Examples

Illustrative plan:

```text
Goal: split bridge/confluxApi.ts (large) by domain without changing window.conflux.
Invariants: ConfluxApi type, every method name, installConfluxBridge() behaviour.
Steps: move chat methods to bridge/chat.ts -> re-export -> typecheck -> renderer tests -> repeat.
Verification: pnpm --filter @conflux/desktop typecheck && pnpm --filter @conflux/desktop test; one E2E smoke spec.
```

## Checklist

- [ ] Baseline tests recorded before changes.
- [ ] Invariants listed and unchanged (contract tests and parity still pass).
- [ ] No behaviour change, no new dependency, no lockfile churn.
- [ ] Security boundaries untouched (renderer isolation, policy, redaction, audit).
- [ ] Tests moved with code; none deleted or weakened.
- [ ] Results reported: what ran, what did not.

## Common pitfalls

- Renaming a serde field or zod key "for consistency" - this is a breaking contract change.
- Moving a `data-testid` element and breaking E2E selectors.
- Mixing a refactor with a fix, making the diff unreviewable.
- Introducing a new abstraction layer the docs do not describe ([docs/architecture.md](../../../docs/architecture.md)).

## Handoff notes

State the invariants and baseline results in the [handoff](../../handoff/HANDOFF_TEMPLATE.md) so `code-reviewer` can verify equivalence. Behavioural bugs discovered during the refactor are recorded as Known Issues, not silently fixed.
