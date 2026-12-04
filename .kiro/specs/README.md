# CONFLUX Specs

Spec-driven development for CONFLUX features in Kiro.

**Status: no specs exist yet.** This folder contains only templates. Do not treat anything here as a completed or approved specification.

Full workflow description: [../docs/SPECS_WORKFLOW.md](../docs/SPECS_WORKFLOW.md). Steering that every spec must respect: [../steering/](../steering/) — especially [product.md](../steering/product.md), [security.md](../steering/security.md), [api-conventions.md](../steering/api-conventions.md), [frontend-standards.md](../steering/frontend-standards.md) and [testing-standards.md](../steering/testing-standards.md).

## Workflow

```text
Requirements → Design → Tasks → Implementation → Verification
```

| Phase | Output | Gate before moving on |
|---|---|---|
| Requirements | `requirements.md` — user stories and EARS acceptance criteria | Human confirms scope, non-goals and measurable criteria |
| Design | `design.md` — end-to-end trace through every layer, contracts, security, tests | Human confirms contracts (IPC/API/DB) and security model |
| Tasks | `tasks.md` — ordered, dependency-linked, each with files and verification | Every requirement maps to at least one task and one test |
| Implementation | Code changes, one task at a time, in order | Task's own verification passes |
| Verification | Checks from the tasks' completion checklist actually run | All required checks pass or are reported as not run, with reasons |

Rules:

- Requirements come from the user and the canonical docs in `docs/` — never invented. Anything unknown is written as `TODO: confirm` and resolved before design is approved.
- Design reuses existing channels, routes, tables, stores, components and tokens; new ones are justified.
- A spec is not "done" until the verification phase has real results. Never mark a task complete without running its checks.

## Folder convention

```text
.kiro/specs/
  README.md
  _templates/
    requirements.template.md
    design.template.md
    tasks.template.md
  <feature-kebab-case>/        # e.g. team-chat-mentions (illustrative name only)
    requirements.md
    design.md
    tasks.md
```

- Folder name: short kebab-case feature name.
- Copy the three templates, drop `.template` from the names, and fill them in phase by phase.
- Keep the spec next to the work: update it when the design changes during implementation instead of letting it drift.

## Templates

- [_templates/requirements.template.md](_templates/requirements.template.md)
- [_templates/design.template.md](_templates/design.template.md)
- [_templates/tasks.template.md](_templates/tasks.template.md)

Templates exist for future, genuine specs. Writing guidance: [../skills/spec-writing/SKILL.md](../skills/spec-writing/SKILL.md). Starting prompt: [../prompts/new-feature.md](../prompts/new-feature.md).
