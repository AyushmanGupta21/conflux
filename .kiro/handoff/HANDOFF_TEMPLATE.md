# Agent Handoff

> Copy this template into your final response (or into `.kiro/handoff/log/<date>-<slug>.md` if the user wants a durable record). Fill every section. Write `n/a` when a section does not apply and `TODO: confirm` when a fact could not be established. Never claim a command passed without quoting its result. See [README.md](README.md) and [CHECKLIST_BEFORE_HANDOFF.md](CHECKLIST_BEFORE_HANDOFF.md).

## 1. Task Information

- Task title:
- Task / spec reference (e.g. `.kiro/specs/<feature>/tasks.md` task number, or `n/a`):
- Date:
- Branch (as reported by the user or `git status`, or `unknown`):

## 2. Previous Agent

- Agent name (e.g. `orchestrator`, `backend-engineer`) or `user`:
- What it was asked to do (one sentence):

## 3. Receiving Agent

- Agent name the work goes to next (see [AGENT_ROUTING.md](AGENT_ROUTING.md)):
- Why this agent:

## 4. Objective

One or two sentences describing the outcome the receiving agent must achieve, plus the acceptance criteria as a checklist.

## 5. Project Context

- Relevant canonical docs (e.g. `docs/api.md`, `docs/guides/03-ipc-guide.md`, `docs/database.md`):
- Relevant steering files (`.kiro/steering/...`):
- Affected layers (renderer / IPC / Tauri core / API / database / realtime / docs):
- Constraints the receiver must respect (security, scope, out-of-scope items):

## 6. Work Completed

Bullet list of what was actually done in this step. Facts only, no plans.

## 7. Files Inspected

Repo-relative paths that were read to reach the conclusions above (helps the receiver avoid re-reading blindly).

## 8. Files Modified

Repo-relative paths created, changed or deleted, with a one-line reason each. Read-only agents write `none (read-only agent)`.

## 9. Technical Decisions

Each decision with the alternative considered and why it was rejected. Note any contract (IPC channel, API route, schema, migration) introduced or changed, with exact names.

## 10. Tests and Verification

| Command | Run? | Result (quoted summary line / exit status) |
| --- | --- | --- |
| e.g. `pnpm --filter @conflux/api test` | yes / no | e.g. quoted pass/fail line, or `not run: <reason>` |

Never write "passes" without a quoted result from this session.

## 11. Pending Work

What remains inside this task's scope and is not done yet.

## 12. Known Issues

Defects, warnings or doc/code mismatches observed but not fixed, with file:line where possible.

## 13. Risks and Blockers

Security-relevant changes needing `security-auditor`, missing prerequisites (e.g. `pnpm infra:up`, a migrated test DB, an E2E build), unclear requirements, or decisions that need the user.

## 14. Required Next Actions

Ordered, concrete steps for the receiving agent, each with the file(s) and the command to verify it.

## 15. Definition of Done

The checklist the receiving agent must satisfy before handing off again (copy from the spec or brief and add anything this step discovered).

## 16. Final Status

One of: `complete` / `complete with follow-ups` / `partial` / `blocked` — plus one sentence explaining why.
