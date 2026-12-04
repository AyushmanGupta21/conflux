# Specs workflow

Specs turn a feature request into reviewed requirements, a design and an ordered task list before code is written. Each feature gets a folder `.kiro/specs/<feature>/` with three files, written in order:

```text
requirements.md  →  design.md  →  tasks.md
```

Templates: [../specs/_templates/requirements.template.md](../specs/_templates/requirements.template.md), [../specs/_templates/design.template.md](../specs/_templates/design.template.md), [../specs/_templates/tasks.template.md](../specs/_templates/tasks.template.md). Overview: [../specs/README.md](../specs/README.md). Skill: [../skills/spec-writing/SKILL.md](../skills/spec-writing/SKILL.md).

## 1. Requirements

- User stories and acceptance criteria that can be tested.
- Source of truth: cite the relevant `docs/*.md` (e.g. `docs/collaboration.md`, `docs/agent-system.md`).
- Include collaboration cases CONFLUX cares about: two humans, multiple agents, reconnect, ordering, authorization, conflicts.
- Gate: the user approves before design starts.

## 2. Design

Trace every affected layer, naming real paths and contracts:

| Layer | Where | Document in design |
| --- | --- | --- |
| Renderer | `apps/desktop/src/renderer/src/**` | components, store, all UI states |
| IPC | `packages/ipc/src/channels.ts`, `events.ts` | channel names (`domain:action`) and zod shapes |
| Tauri core | `apps/desktop/src-tauri/src/**` | commands/domains, filesystem/process access |
| API | `apps/api/src/**` (`<feature>Routes.ts`) | routes, envelope `{data, request_id, trace_id}`, `ApiError` codes, permissions, `withTenant` |
| Database | `packages/db/src/schema.ts`, `packages/db/migrations/NNNN_name.sql` | tables, columns, RLS, migration number |
| Realtime | events → NATS → WebSocket gateway | event names, ordering, authorization |
| Security | `docs/security.md` | validate → authorize → policy → approve → execute → audit → verify |
| Docs | `docs/api.md`, `docs/guides/03-ipc-guide.md`, `docs/database.md`, … | which need updates |

Gate: the user approves; `frontend-architect` and `security-auditor` can review the design read-only.

## 3. Tasks

- Small, ordered tasks; each names its owner agent ([../handoff/AGENT_ROUTING.md](../handoff/AGENT_ROUTING.md)), files, acceptance criteria and verification command.
- Order: contract → implementation → tests → review → docs.
- Mark parallel-safe tasks explicitly.

## Executing a spec with agents

1. Ask `orchestrator` to execute `.kiro/specs/<feature>/tasks.md`.
2. It delegates each task with a brief ([../handoff/SPAWN_PLAYBOOK.md](../handoff/SPAWN_PLAYBOOK.md)) and checks each returned handoff.
3. Task status in `tasks.md` is updated only when the handoff's verification evidence supports it.
4. Final report follows `CLAUDE.md` section 11.

How Kiro's built-in spec UI interacts with hand-made spec folders (e.g. task run buttons) is `TODO: confirm`; the files work as plain Markdown either way.

Starter prompt: [../prompts/new-feature.md](../prompts/new-feature.md).
