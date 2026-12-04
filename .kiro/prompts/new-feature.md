# Prompt: New feature (spec-driven)

Copy, fill the `<…>` fields, and send. Suggested lead agent: `orchestrator` (routes to `frontend-architect`, `backend-engineer`, `ui-implementer`, `test-engineer`, `security-auditor`, `docs-writer` per [../handoff/AGENT_ROUTING.md](../handoff/AGENT_ROUTING.md)).

---

I want to add a feature to CONFLUX: **<feature name>**.

**Intent:** <what the user should be able to do, and why — one or two sentences>
**Who:** <developer / technical lead / project member / agent operator>
**Known constraints or non-goals:** <…>

Work spec-first. Do not write production code until I approve the design.

1. **Understand.** Read `CLAUDE.md`, `agents.md`, and the steering in `.kiro/steering/` (`product.md`, `tech.md`, `structure.md`, `security.md`, plus the area files that apply: `frontend-standards.md`, `api-conventions.md`, `testing-standards.md`, `accessibility.md`, `performance.md`). Read the canonical docs in `docs/` that define this area and `docs/project-status.md` (current features and limitations).
2. **Inspect.** Search the repo for existing channels (`packages/ipc/src/channels.ts`), routes (`apps/api/src/*/*Routes.ts`), tables (`packages/db/src/schema.ts`), stores, components and tokens this feature can reuse. List what you found with repo-relative paths. Do not invent API shapes, models, channels or tokens the repo already defines.
3. **Requirements.** Create `.kiro/specs/<feature-kebab>/requirements.md` from [../specs/_templates/requirements.template.md](../specs/_templates/requirements.template.md), using EARS criteria. Answer every CONFLUX prompt (authorization/RLS, agents vs humans, two humans + multiple agents, offline/reconnect, realtime, audit, every UI state, limits). Mark unknowns `TODO: confirm` and ask me about them. Stop for my approval.
4. **Design.** Create `design.md` from [../specs/_templates/design.template.md](../specs/_templates/design.template.md), tracing UI → state → IPC/API → domain service → persistence → realtime/events → agent/context/verification → audit → tests. Walk the security flow validate → authorize → policy → approve → execute → audit → verify. Stop for my approval.
5. **Tasks.** Create `tasks.md` from [../specs/_templates/tasks.template.md](../specs/_templates/tasks.template.md): ordered, dependency-linked, each with files and verification; map every requirement to tasks and tests.
6. **Implement** one task at a time, smallest complete change, connecting every affected layer. Keep existing `data-testid`, `aria-*` and asserted text intact.
7. **Verify** with the completion checklist (typecheck, unit, integration, Rust, E2E, channel parity, security, accessibility). Report each as pass / fail / not run with reason.
8. **Report** in the CLAUDE.md §11 format (Implemented, Files, Tests, Security, Known limitations, Next dependency). If work remains, write a handoff per [../steering/handoff-protocol.md](../steering/handoff-protocol.md).

Skills to use as needed: [spec-writing](../skills/spec-writing/SKILL.md), [api-design](../skills/api-design/SKILL.md), [database-schema-design](../skills/database-schema-design/SKILL.md), [api-integration](../skills/api-integration/SKILL.md), [frontend-component-design](../skills/frontend-component-design/SKILL.md), [frontend-state-management](../skills/frontend-state-management/SKILL.md), [frontend-forms-and-validation](../skills/frontend-forms-and-validation/SKILL.md), [frontend-routing-and-navigation](../skills/frontend-routing-and-navigation/SKILL.md), [auth-and-session](../skills/auth-and-session/SKILL.md), [writing-unit-tests](../skills/writing-unit-tests/SKILL.md), [writing-e2e-tests](../skills/writing-e2e-tests/SKILL.md), [security-review](../skills/security-review/SKILL.md), [documentation-writing](../skills/documentation-writing/SKILL.md).

Stop and ask me if requirements conflict, a security boundary is unclear, a destructive action is ambiguous, a dependency is missing, or the existing architecture cannot safely support this.
