---
name: spec-writing
description: Turn a CONFLUX feature request into a reviewed spec folder .kiro/specs/<feature>/ with requirements.md (user stories + EARS acceptance criteria), design.md (every affected layer - renderer, typed IPC, Tauri core, API, Postgres/RLS, realtime, security, docs - with real paths and contracts) and tasks.md (small ordered tasks with owner agent, files and verification command), filled from the templates in .kiro/specs/_templates/. Use when starting a non-trivial feature or change that spans more than one layer or needs approval before coding.
---

# Spec writing

## Purpose

Make intent, contracts and verification explicit before code is written, so implementing agents do not guess API shapes, models, IPC channels or security exceptions ([CLAUDE.md](../../../CLAUDE.md) section 2). The workflow is described in [SPECS_WORKFLOW.md](../../docs/SPECS_WORKFLOW.md); this skill is the how-to.

## When to use

- A feature touches two or more layers (e.g. UI + IPC + Rust, or API + DB + realtime).
- Requirements are ambiguous, collaborative (two humans, agents, reconnect) or security-sensitive.
- The user asks for a plan or spec first.

Skip for a one-file bug fix with an obvious test; use [debugging-playbook](../debugging-playbook/SKILL.md) instead.

## Inputs needed

- The request in the user's words.
- Relevant canonical docs (`docs/idea.md`, `docs/collaboration.md`, `docs/agent-system.md`, `docs/api.md`, `docs/database.md`, `docs/security.md`, `docs/ui-ux.md`, `docs/tasks.md`...).
- Templates: [requirements](../../specs/_templates/requirements.template.md), [design](../../specs/_templates/design.template.md), [tasks](../../specs/_templates/tasks.template.md).

## Step-by-step procedure

1. **Create the folder** `.kiro/specs/<feature>/` (kebab-case) and copy the three templates as `requirements.md`, `design.md`, `tasks.md`. Keep every template heading; write `n/a` or `TODO: confirm` rather than deleting one.
2. **Requirements** (`requirements.md`):
   - Sections 1-2 (Overview, Problem): what and why, with source docs cited by path and section.
   - Section 3 user stories as table rows `US-n`: As a <developer / technical lead / project member / agent operator>, I want <capability>, so that <outcome>.
   - Section 4 functional requirements `FR-n`, one behaviour each, in **EARS** (the template's exact forms):
     | Pattern | Form |
     |---|---|
     | Ubiquitous | `THE SYSTEM SHALL <response>.` |
     | Event-driven | `WHEN <trigger>, THE SYSTEM SHALL <response>.` |
     | Unwanted behaviour | `IF <condition>, THEN THE SYSTEM SHALL <response>.` |
     | State-driven | `WHILE <state>, THE SYSTEM SHALL <response>.` |
     | Optional feature | `WHERE <feature/config is present>, THE SYSTEM SHALL <response>.` |
     Each FR row links back to a `US-n`. Answer every "CONFLUX prompt" under section 4 or mark it not applicable with a reason.
   - Always cover: authorization (non-member, wrong org, insufficient role), validation limits, offline/reconnect, ordering/concurrency, conflicts, two humans + agents where relevant, UI states (loading, empty, error, disabled, success, keyboard/focus, reduced motion), audit.
   - Section 6 acceptance criteria `AC-n` (Given/When/Then), each mapped to FR ids and to the test that verifies it (unit / integration / E2E / Rust / manual).
   - Sections 5, 7-11: non-functional requirements, edge cases, constraints, dependencies, out of scope, open questions (unknowns as `TODO: confirm`). **Gate**: user approves before design.
3. **Design** (`design.md`; template sections: architecture overview, key decisions, components and modules, data models, contracts (IPC / HTTP API / Events), data flow, security, error handling, performance, testing strategy, alternatives considered, open questions). Trace each layer with real names:
   - Renderer: components and zustand store under `apps/desktop/src/renderer/src/<area>/`, `data-testid`s, all UI states ([frontend standards](../../steering/frontend-standards.md)).
   - IPC: new `domain:action` channels in `packages/ipc/src/channels.ts` / events in `events.ts`, zod request/response, `IpcResult` error codes.
   - Tauri core: handler location (`src-tauri/src/ipc`, `domains/<domain>/`), services used (`fs/pathsafe`, `services/process`, `ssrf`, `redact`, `audit`), policy/approval needs.
   - API: `<feature>Routes.ts` (registered in `server.ts` and `testing/harness.ts`), paths under `/api/v1`, `ok()` envelope, `ApiError` codes, permission strings for `requireProjectAccess`, idempotency.
   - Database: tables/columns in `packages/db/src/schema.ts`, next migration `packages/db/migrations/NNNN_name.sql`, RLS (`ENABLE` + `FORCE` + tenant policy), roles.
   - Realtime: event names queued with `queueEvent`, payload (ids, not sensitive bodies), who may receive them.
   - Security: walk validate -> authorize -> policy -> approve -> execute -> audit -> verify; list untrusted inputs ([security steering](../../steering/security.md)).
   - Alternatives considered and why rejected; docs to update. **Gate**: user approval; optional read-only review by `frontend-architect` and `security-auditor`.
4. **Tasks** (`tasks.md`): tasks `T1, T2...` grouped in the template's phases (1 Contracts and persistence, 2 Services, 3 Renderer, 4 End-to-end and hardening), using its legend `[ ]` / `[~]` / `[x]` / `[!]`. Each task fills Requirements (FR/AC ids), Depends on, Files/modules, Change, Verification command (e.g. `pnpm --filter @conflux/api test:integration`, `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`, `node apps/desktop/scripts/check-channel-parity.mjs --strict`) and Tests required; name the owner agent (`backend-engineer`, `ui-implementer`, `test-engineer`, ...) and mark parallel-safe tasks. A task becomes `[x]` only after its verification actually ran and passed.
5. **Trace check**: fill the "Requirement coverage" section so every FR/AC id appears in the design and in at least one task with a test.

## Project-specific conventions

- Do not invent contracts that already exist: search `packages/ipc`, `apps/api/src`, `packages/db/src/schema.ts` first and reuse names.
- Use project vocabulary: project, member, roles `member | developer | reviewer | maintainer | admin | owner` (`MemberRole` in `packages/db/src/schema.ts`), agent session, changeset, claim, invitation, team chat, snapshot.
- Chat and teammate content are untrusted data; requirements must not let them become agent instructions.
- Status in `tasks.md` changes only on verified evidence from a handoff.

## Examples

Illustrative EARS criteria:

```text
FR-1 WHEN a project member sends a team chat message, THE SYSTEM SHALL show it to every other member of that project without a refresh. (US-1)
FR-2 IF the sender is not a member of the project, THEN THE SYSTEM SHALL respond 404 NOT_FOUND and store nothing. (US-1)
FR-3 WHILE the desktop is offline, THE SYSTEM SHALL keep the composer disabled and explain why. (US-1)
AC-1 Given two members in one project, when one sends "hi", then the other's chat shows "hi" without reload. (FR-1; new E2E spec)
```

Illustrative task:

```text
- [ ] **T3 - DELETE own chat message** (backend-engineer)
  - Requirements: FR-4, AC-3
  - Depends on: T1
  - Files/modules: `apps/api/src/chat/chatRoutes.ts`, `apps/api/src/chat/chat.int.test.ts`
  - Verification: `pnpm --filter @conflux/api test:integration`
```

## Checklist

- [ ] Folder and three files created from templates; no heading removed.
- [ ] Every FR is EARS in the template's form, numbered, linked to a US; every AC maps to FRs and a test.
- [ ] Authorization, offline/reconnect, concurrency and UI states covered.
- [ ] Design names real paths, channels, routes, tables, events, error codes.
- [ ] Security walk-through present.
- [ ] Each task has owner, files, requirement ids, verification command.
- [ ] Approval gates recorded.

## Common pitfalls

- Vague criteria ("should be fast", "works well"): give numbers or observable outcomes.
- Designing only the happy path or only one layer.
- Proposing a new library or architecture the canonical docs do not support without flagging it for approval.
- Tasks too large to verify in one handoff.

## Handoff notes

The `orchestrator` executes `tasks.md` and briefs each agent with the relevant task and requirement ids ([handoff-writing](../handoff-writing/SKILL.md), [SPAWN_PLAYBOOK.md](../../handoff/SPAWN_PLAYBOOK.md)).
