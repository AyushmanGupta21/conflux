# Example: frontend-architect → backend-engineer

> **Illustrative example — not a record of past work.** It shows the shape of a good handoff using real CONFLUX paths. The scenario, decisions and statuses are invented for teaching; verify everything against the repository before acting on anything similar.

Scenario: the renderer needs to let a user change a task's priority from the task panel. `platform:updateTask` in `packages/ipc/src/channels.ts` currently accepts `id`, `status` and `assignedAgentId` only. The REST `PATCH /projects/:projectId/tasks/:taskId` in `apps/api/src/tasks/taskRoutes.ts` already accepts `priority`.

---

# Agent Handoff

## 1. Task Information

- Task title: Allow changing task priority from the renderer
- Task / spec reference: `.kiro/specs/task-priority-edit/tasks.md` task 1 (hypothetical spec)
- Date: (date of the session)
- Branch: unknown

## 2. Previous Agent

- Agent name: `frontend-architect`
- What it was asked to do: design the renderer change and the IPC contract it needs.

## 3. Receiving Agent

- Agent name: `backend-engineer`
- Why: the IPC schema in `packages/ipc` and the Tauri handler are backend-owned per [../AGENT_ROUTING.md](../AGENT_ROUTING.md); the renderer cannot proceed until the contract exists.

## 4. Objective

Extend `platform:updateTask` so the renderer can set a task's priority.

- [ ] `platformUpdateTaskRequest` gains an optional `priority` field reusing the existing priority enum (no new enum).
- [ ] The Rust handler for `platform:updateTask` in `apps/desktop/src-tauri/src/domains/platform/mod.rs` accepts and applies it.
- [ ] Channel parity holds (`node apps/desktop/scripts/check-channel-parity.mjs --strict`).
- [ ] An IPC contract test covers valid and invalid priority values.

## 5. Project Context

- Docs: `docs/guides/03-ipc-guide.md`, `docs/api.md` (tasks section)
- Steering: `.kiro/steering/api-conventions.md`, `.kiro/steering/security.md`
- Layers: IPC contract, Tauri core (this handoff); renderer later (`ui-implementer`)
- Constraints: do not change the REST API; keep the field optional so existing callers are unaffected.

## 6. Work Completed

- Located the existing task channels and their request/response schemas.
- Confirmed the REST update body already validates `priority`.
- Designed the renderer change (priority menu in the task panel) — to be implemented after this contract lands.

## 7. Files Inspected

- `packages/ipc/src/channels.ts`
- `apps/api/src/tasks/taskRoutes.ts`
- `apps/desktop/src-tauri/src/domains/platform/mod.rs`
- `apps/desktop/src/renderer/src/issues/issueStore.ts`

## 8. Files Modified

none (read-only agent)

## 9. Technical Decisions

- Extend the existing `platform:updateTask` rather than adding a new `platform:setTaskPriority` channel — fewer channels, same authorization path. Rejected alternative: a dedicated channel, which would duplicate validation.
- Reuse the priority values the API already validates; `TODO: confirm` the exact enum to import (check whether `packages/ipc` already exports a priority schema).

## 10. Tests and Verification

| Command | Run? | Result |
| --- | --- | --- |
| `pnpm --filter @conflux/ipc test` | no | not run: read-only agent |
| `node apps/desktop/scripts/check-channel-parity.mjs --strict` | no | not run: read-only agent |

## 11. Pending Work

- Contract change (this handoff), then renderer implementation by `ui-implementer`.

## 12. Known Issues

n/a

## 13. Risks and Blockers

- IPC contract change → route to `security-auditor` after implementation (input validation in both zod and Rust).

## 14. Required Next Actions

1. Add optional `priority` to `platformUpdateTaskRequest` in `packages/ipc/src/channels.ts`.
2. Update the Rust request struct and `update_task` call in `apps/desktop/src-tauri/src/domains/platform/mod.rs`; reject unknown values.
3. Add a contract test in `packages/ipc/src/__tests__/`.
4. List verification commands for `test-engineer`: `pnpm --filter @conflux/ipc test`, `node apps/desktop/scripts/check-channel-parity.mjs --strict`, `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`.
5. Flag `docs/guides/03-ipc-guide.md` for `docs-writer`.

## 15. Definition of Done

All acceptance criteria in section 4 are met, the handoff to `test-engineer` lists the commands above, and the security-relevant change is flagged.

## 16. Final Status

`complete` — design delivered; implementation is the receiver's task.
