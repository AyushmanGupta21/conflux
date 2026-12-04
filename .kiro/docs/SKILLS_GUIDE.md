# Skills guide

Skills are focused playbooks in [../skills/](../skills/), one folder per skill: `.kiro/skills/<name>/SKILL.md`.

## Format

```markdown
---
name: code-review
description: Review CONFLUX changes for correctness, contract drift and missing tests; use when ...
---
# Code review
...
```

- Front matter must be the first bytes of the file.
- `name` must equal the folder name.
- `description` is how Kiro discovers the skill — make it specific about *when* to use it.

## Using skills

- In chat: invoke with `/name`, e.g. `/code-review`, `/debugging-playbook`.
- Automatically: Kiro may pick a skill whose `description` matches the request.
- In custom agents: an agent loads a skill only if its `resources` list a `skill://` path, e.g. `"skill://.kiro/skills/code-review/SKILL.md"`.

## Skills in this workspace

| Group | Skills |
| --- | --- |
| Frontend | `frontend-component-design`, `frontend-state-management`, `frontend-styling-and-theming`, `frontend-responsive-layout`, `frontend-accessibility-audit`, `frontend-performance-optimization`, `frontend-forms-and-validation`, `frontend-routing-and-navigation`, `frontend-animation-and-motion`, `frontend-design-system`, `frontend-testing` |
| Backend / data | `api-integration`, `api-design`, `database-schema-design`, `auth-and-session`, `error-handling-and-logging` |
| Quality | `code-review`, `debugging-playbook`, `refactoring`, `writing-unit-tests`, `writing-e2e-tests`, `security-review`, `dependency-upgrade` |
| Delivery | `ci-cd-pipeline`, `documentation-writing`, `git-commit-and-pr`, `spec-writing`, `handoff-writing` |

## Which agent loads which skill

| Agent | Skills (via `skill://` resources) |
| --- | --- |
| `orchestrator` | spec-writing, handoff-writing |
| `frontend-architect` | frontend-component-design, frontend-state-management, frontend-design-system, frontend-routing-and-navigation, frontend-accessibility-audit, frontend-performance-optimization, api-integration, handoff-writing |
| `ui-implementer` | frontend-component-design, frontend-state-management, frontend-styling-and-theming, frontend-responsive-layout, frontend-forms-and-validation, frontend-animation-and-motion, frontend-design-system, frontend-accessibility-audit, api-integration, frontend-testing, handoff-writing |
| `backend-engineer` | api-design, api-integration, database-schema-design, auth-and-session, error-handling-and-logging, writing-unit-tests, handoff-writing |
| `test-engineer` | writing-unit-tests, writing-e2e-tests, frontend-testing, debugging-playbook, handoff-writing |
| `code-reviewer` | code-review, security-review, frontend-accessibility-audit, handoff-writing |
| `security-auditor` | security-review, auth-and-session, dependency-upgrade, handoff-writing |
| `docs-writer` | documentation-writing, handoff-writing |
| `debugger` | debugging-playbook, error-handling-and-logging, writing-unit-tests, handoff-writing |
| `refactor-specialist` | refactoring, code-review, writing-unit-tests, handoff-writing |

`ci-cd-pipeline` and `git-commit-and-pr` are not attached to any agent (release and git actions stay with the user); use them directly with `/ci-cd-pipeline` or `/git-commit-and-pr`.

## Adding a skill

1. Create `.kiro/skills/<name>/SKILL.md` with `name: <name>` and a specific `description`.
2. Use real CONFLUX paths and commands; `TODO: confirm` where unsure.
3. Add the `skill://.kiro/skills/<name>/SKILL.md` resource to the agents that need it (see [AGENTS_GUIDE.md](AGENTS_GUIDE.md)).
4. Update the tables above.

See also: [TROUBLESHOOTING.md](TROUBLESHOOTING.md#skills-not-activating).
