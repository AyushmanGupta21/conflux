# Example: backend-engineer → code-reviewer

> **Illustrative example — not a record of past work.** The scenario, file contents and statuses below are invented to show the handoff shape with real CONFLUX paths. Verify everything against the repository.

Scenario: continuing [frontend-to-backend.md](frontend-to-backend.md), `backend-engineer` has added the optional `priority` field to `platform:updateTask`, and `test-engineer` has run the narrow checks. The work now goes to review.

---

# Agent Handoff

## 1. Task Information

- Task title: Allow changing task priority from the renderer — contract change
- Task / spec reference: `.kiro/specs/task-priority-edit/tasks.md` task 1 (hypothetical spec)
- Date: (date of the session)
- Branch: unknown

## 2. Previous Agent

- Agent name: `backend-engineer` (implementation), with test results supplied by `test-engineer`
- What it was asked to do: extend `platform:updateTask` with optional `priority`.

## 3. Receiving Agent

- Agent name: `code-reviewer` (in parallel with `security-auditor`)
- Why: every code change is reviewed before done; IPC changes also need a security review.

## 4. Objective

Review the contract change for correctness, parity between zod and Rust, and test coverage.

- [ ] Zod schema and Rust struct agree on name, optionality and allowed values.
- [ ] Invalid values are rejected in both layers.
- [ ] Tests cover valid, invalid and omitted `priority`.

## 5. Project Context

- Docs: `docs/guides/03-ipc-guide.md`
- Steering: `.kiro/steering/coding-standards.md`, `.kiro/steering/api-conventions.md`, `.kiro/steering/security.md`
- Layers: IPC contract, Tauri core
- Constraints: read-only review; REST API unchanged.

## 6. Work Completed

- Added optional `priority` to `platformUpdateTaskRequest`.
- Updated the Rust request struct and handler to accept and validate it.
- Added contract tests for valid/invalid/omitted values.

## 7. Files Inspected

- `packages/ipc/src/channels.ts`
- `apps/desktop/src-tauri/src/domains/platform/mod.rs`
- `apps/api/src/tasks/taskRoutes.ts` (to mirror allowed values)

## 8. Files Modified

- `packages/ipc/src/channels.ts` — optional `priority` on `platformUpdateTaskRequest`
- `apps/desktop/src-tauri/src/domains/platform/mod.rs` — accept and validate `priority`
- `packages/ipc/src/__tests__/ipcContracts.test.ts` — contract cases

## 9. Technical Decisions

- Optional field keeps existing callers (`issueStore.ts`, `sharedStore.ts`) compatible.
- Validation duplicated in Rust deliberately: the core never trusts renderer input even after zod.

## 10. Tests and Verification

| Command | Run? | Result |
| --- | --- | --- |
| `pnpm --filter @conflux/ipc test` | yes (by `test-engineer`) | `<quoted summary line would go here>` |
| `node apps/desktop/scripts/check-channel-parity.mjs --strict` | yes (by `test-engineer`) | `<quoted output would go here>` |
| `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` | no | not run: user declined the long Rust build this session |
| `pnpm --filter @conflux/desktop typecheck` | no | not run: renderer not yet changed |

## 11. Pending Work

- Renderer priority menu (`ui-implementer`).
- `docs/guides/03-ipc-guide.md` update (`docs-writer`).

## 12. Known Issues

- None observed in the change itself; `cargo test` not run (see above).

## 13. Risks and Blockers

- IPC boundary change → `security-auditor` reviewing in parallel.

## 14. Required Next Actions

1. Review the three modified files; report findings as `ID | Severity | file:line | Finding | Evidence | Recommended fix`.
2. Confirm zod/Rust parity by reading both definitions.
3. Give a verdict: approve / approve with nits / changes required.

## 15. Definition of Done

Every modified file read; every finding cites file:line; verdict given; unreviewed areas listed.

## 16. Final Status

`complete with follow-ups` — contract implemented and partially verified; `cargo test`, renderer work and docs remain.
