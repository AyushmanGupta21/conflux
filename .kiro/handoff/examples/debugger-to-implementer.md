# Example: debugger → backend-engineer

> **Illustrative example — not a record of past work.** The bug, evidence and line references below are invented to demonstrate an evidence-first handoff using real CONFLUX paths. Do not treat them as real findings.

Scenario: a user reports that changing a task's status from the task panel sometimes shows an error toast although the change is saved. `test-engineer` reports an intermittent failure in the tasks integration test.

---

# Agent Handoff

## 1. Task Information

- Task title: Task status update shows error toast despite success
- Task / spec reference: n/a (bug report)
- Date: (date of the session)
- Branch: unknown

## 2. Previous Agent

- Agent name: `debugger`
- What it was asked to do: reproduce and find the root cause; do not fix.

## 3. Receiving Agent

- Agent name: `backend-engineer`
- Why: root cause is in `apps/api/src/tasks/taskRoutes.ts`, which is backend-owned.

## 4. Objective

Fix the response for task status updates so successful updates return the standard success envelope, and add a regression test.

- [ ] Successful `PATCH /projects/:projectId/tasks/:taskId` returns `{data, request_id, trace_id}`.
- [ ] Regression test reproduces the original failure and passes after the fix.

## 5. Project Context

- Docs: `docs/api.md` (tasks, envelope, error codes)
- Steering: `.kiro/steering/api-conventions.md`, `.kiro/steering/testing-standards.md`
- Layers: API only (renderer behaviour is a symptom)
- Constraints: do not change the renderer error handling to hide the symptom.

## 6. Work Completed

- Reproduced with the integration test (see section 10).
- Traced renderer → bridge → API call; the renderer treats the response as an error because the envelope is missing in one code path.
- Ranked hypotheses; hypothesis 1 confirmed by reading the route handler.

## 7. Files Inspected

- `apps/api/src/tasks/taskRoutes.ts`
- `apps/api/src/tasks/tasks.int.test.ts`
- `apps/api/src/envelope.ts`
- `apps/api/src/errors.ts`

## 8. Files Modified

none (diagnosis only; fix not assigned to `debugger`)

## 9. Technical Decisions

- Root cause (example): in the status-change branch of the PATCH handler, the handler replies with the raw task instead of using the shared envelope helper from `apps/api/src/envelope.ts`. Evidence: `<file:line and quoted snippet would go here>`.
- Rejected: changing the renderer to accept both shapes — would hide contract drift.

## 10. Tests and Verification

| Command | Run? | Result |
| --- | --- | --- |
| `pnpm infra:up` | yes (approved by user) | `<quoted output would go here>` |
| `pnpm --filter @conflux/api test:integration` (runs `*.int.test.ts`; `pnpm --filter @conflux/api test` runs unit tests only) | yes (approved by user) | `<quoted failing assertion would go here>` |

## 11. Pending Work

- Apply the fix and regression test (receiver).

## 12. Known Issues

- Other handlers in `taskRoutes.ts` were not audited for the same pattern — `TODO: confirm`.

## 13. Risks and Blockers

- Integration tests require `pnpm infra:up` and a migrated test DB.

## 14. Required Next Actions

1. Use the shared envelope helper in the affected branch of `apps/api/src/tasks/taskRoutes.ts`.
2. Add a regression case to `apps/api/src/tasks/tasks.int.test.ts` asserting the envelope on status updates.
3. Hand off to `test-engineer` with `pnpm --filter @conflux/api test` (unit) and `pnpm --filter @conflux/api test:integration` (needs `pnpm infra:up` and a migrated test DB).
4. Hand off to `code-reviewer`.

## 15. Definition of Done

Envelope correct on all PATCH paths; regression test added and run with a quoted result; reviewed.

## 16. Final Status

`complete` — root cause identified with evidence; fix assigned to `backend-engineer`.
