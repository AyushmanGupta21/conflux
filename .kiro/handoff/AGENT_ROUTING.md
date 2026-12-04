# Agent routing

Which CONFLUX agent owns which part of the repository, how requests map to agents, and how work flows between them. Agent definitions live in [../agents/](../agents/).

## Ownership table

| Area | Paths | Owner (writes) | Advisors (read-only) |
| --- | --- | --- | --- |
| Renderer UI, stores, styling, renderer tests | `apps/desktop/src/renderer/src/**` | `ui-implementer` | `frontend-architect`, `code-reviewer` |
| IPC contract | `packages/ipc/src/channels.ts`, `packages/ipc/src/events.ts`, `packages/ipc/src/__tests__/**` | `backend-engineer` | `frontend-architect`, `security-auditor` |
| Tauri v2 Rust core | `apps/desktop/src-tauri/src/**` | `backend-engineer` | `security-auditor` |
| REST API (Fastify 5) | `apps/api/src/**` (`<feature>Routes.ts`) | `backend-engineer` | `security-auditor` |
| Database schema and migrations | `packages/db/src/schema.ts`, `packages/db/migrations/NNNN_name.sql` | `backend-engineer` | `security-auditor` |
| Shared packages | `packages/permissions`, `packages/agent-sdk`, `packages/tool-sdk`, `packages/config` | `backend-engineer` | `security-auditor` |
| Tests | `**/*.test.ts(x)`, `**/*.unit.test.ts`, `**/*.int.test.ts`, `apps/desktop/tests/*.e2e.spec.ts`, Rust `#[cfg(test)]` / `tests.rs` | `test-engineer` | `code-reviewer` |
| Docs | `docs/**`, package READMEs, `.kiro/**/*.md` | `docs-writer` | — |
| Cross-cutting restructuring | any, per brief | `refactor-specialist` | `code-reviewer` |
| Bug diagnosis | any, per brief | `debugger` (diagnoses; fixes only when assigned) | — |
| Plans and specs | `.kiro/specs/**` | `orchestrator` | — |

Only one agent holds write ownership of a file at a time. Root contracts (`CLAUDE.md`, `agents.md`), lockfiles, CI and release configuration are changed only on explicit user request.

## Request → agent

| Request looks like… | Start with | Then |
| --- | --- | --- |
| "Add/change a feature" spanning UI + backend | `orchestrator` | see chain A below |
| "Design how screen X should work" | `frontend-architect` | `ui-implementer` |
| "Build/fix this component/panel/form" | `ui-implementer` | `test-engineer` → `code-reviewer` |
| "Add an API route / field / error code" | `backend-engineer` | `test-engineer` → `security-auditor` → `code-reviewer` → `docs-writer` |
| "Add a migration / table / column" | `backend-engineer` | `test-engineer` → `security-auditor` → `docs-writer` |
| "Add/change an IPC channel or Tauri command" | `backend-engineer` | `test-engineer` (incl. channel parity) → `security-auditor` → `docs-writer` |
| "Something is broken / test fails" | `debugger` | owning implementer → `test-engineer` |
| "Review this change" | `code-reviewer` | `security-auditor` if security-relevant |
| "Is this secure?" | `security-auditor` | owning implementer for fixes |
| "Clean up / split / dedupe" | `refactor-specialist` | `test-engineer` → `code-reviewer` |
| "Update the docs" | `docs-writer` | — |

## Parallel-safe pairs

Run together when they do not write the same files:

- `frontend-architect` ∥ `backend-engineer` designing/implementing the contract — only after the IPC/API shape is agreed in the brief.
- `code-reviewer` ∥ `security-auditor` (both read-only).
- `docs-writer` ∥ `code-reviewer` once implementation is frozen.
- `debugger` (diagnosis only) ∥ `code-reviewer` on unrelated files.
- Multiple read-only investigations of different areas.

Never run two writers on the same files, and never run `test-engineer` against code that another agent is still changing.

## Sequential chains

- **A. Cross-layer feature:** `frontend-architect` (design + contract) → `backend-engineer` (packages/ipc, Tauri, API, DB) → `ui-implementer` (renderer) → `test-engineer` → `security-auditor` ∥ `code-reviewer` → fixes by owners → `docs-writer`.
- **B. Bug:** `debugger` → owning implementer (fix + regression test) → `test-engineer` → `code-reviewer`.
- **C. Refactor:** `test-engineer` (characterization tests, if missing) → `refactor-specialist` → `test-engineer` → `code-reviewer`.
- **D. Contract-only change:** `backend-engineer` → `test-engineer` → `security-auditor` → `docs-writer`.

## When to request review

- Always `code-reviewer` after any code change, before reporting done.
- Always `security-auditor` when a change touches: auth/sessions, `@conflux/permissions`, `withTenant`/RLS, IPC channels or the renderer↔core boundary, shell/process execution, filesystem paths, secrets/config, agent tool execution, migrations, or new dependencies.
- `frontend-architect` when a UI change introduces a new pattern, store, or route.

## How results return

1. Each sub-agent ends its response with a filled [HANDOFF_TEMPLATE.md](HANDOFF_TEMPLATE.md).
2. The parent receives only that final response (sub-agent context is isolated).
3. The parent checks it with [CHECKLIST_AFTER_HANDOFF.md](CHECKLIST_AFTER_HANDOFF.md), then either passes it into the next brief or sends it back with specific gaps.
4. The orchestrator integrates all handoffs into the final report required by `CLAUDE.md` section 11.
