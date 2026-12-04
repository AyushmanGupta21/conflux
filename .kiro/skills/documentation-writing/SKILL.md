---
name: documentation-writing
description: Write or update CONFLUX documentation so it stays the source of truth - canonical docs in docs/ (architecture, api, database, security, desktop, collaboration, agent-system, context-engine, ui-ux, deployment, tasks, roadmap), engineer guides in docs/guides/NN-*.md, operations docs in docs/ops/ (env-reference, runbook, production-deployment, workos-switch), and plans in docs/plans/. Use when a change alters behaviour, contracts, configuration, commands or operations, or when docs are found to be stale.
---

# Documentation writing

## Purpose

Keep docs accurate, specific and verifiable. The canonical docs are the contract agents read before coding ([CLAUDE.md](../../../CLAUDE.md), [agents.md](../../../agents.md)); stale docs cause wrong implementations. Follow [coding standards](../../steering/coding-standards.md) for tone and [product](../../steering/product.md) for terminology.

## When to use

- A feature changes an API route, error code, IPC channel, event, table, env var, command, workflow or security behaviour.
- A guide or runbook step no longer matches the repository.
- A spec in `.kiro/specs/` is complete and its decisions must land in canonical docs.

## Inputs needed

- The change (diff, spec, handoff) and the facts it changes.
- The target doc(s); read them fully before editing.

## Step-by-step procedure

1. **Pick the right home** (edit existing docs; do not create parallel ones):
   | Change | Doc |
   |---|---|
   | REST route, envelope, error code | `docs/api.md` |
   | Table, migration, RLS, roles | `docs/database.md` |
   | Threats, auth, secrets, policy | `docs/security.md`, `docs/threat-model.md`, `docs/guides/05-policy-guide.md`, `docs/guides/06-security-guide.md` |
   | Desktop/IPC/Rust core | `docs/desktop.md`, `docs/guides/02-desktop-architecture.md`, `docs/guides/03-ipc-guide.md` |
   | Agents, tools, models | `docs/agent-system.md`, `docs/guides/04-agent-tool-guide.md`, `docs/guides/12-model-gateway.md` |
   | Collaboration/realtime | `docs/collaboration.md`, `docs/guides/07-collaboration-guide.md` |
   | Context engine | `docs/context-engine.md`, `docs/guides/08-context-guide.md` |
   | UI system | `docs/ui-ux.md`, `docs/guides/11-design-system.md` |
   | Backend setup, auth | `docs/guides/13-backend-and-auth.md` |
   | Env vars | `docs/ops/env-reference.md` (table: name, meaning, default, required, secret, source location) |
   | Ops, deploy, incidents | `docs/ops/runbook.md`, `docs/ops/production-deployment.md`, `docs/deployment.md`, `docs/guides/09-release-guide.md`, `docs/guides/10-incident-response-guide.md` |
   | Developer setup, test commands | `docs/guides/01-developer-setup.md` |
   | Task status | `docs/tasks.md`, `docs/project-status.md` |
2. **Verify every fact against the repo**: commands from `package.json` scripts, paths that exist, versions from manifests/compose files, env var names from `packages/config/src/index.ts`. Unknowns are written as `TODO: confirm`, never guessed.
3. **Write concretely**: real commands in fenced blocks, repo-relative paths in backticks, tables for references. Link source locations the way `env-reference.md` does (`file.ts:line` where helpful).
4. **Keep security in mind**: no real credentials, hostnames of personal machines, tokens or personal data. Local-development values from `infra/compose` may be cited only where docs already do (e.g. dev users in the backend guide).
5. **Update cross-references** (spec section numbers like `api.md #119` are used in code comments; do not renumber sections casually).
6. **Review**: re-read the diff, check links resolve, and that examples are labelled illustrative when they are not real output.

## Project-specific conventions

- Canonical doc names match the list in `CLAUDE.md`; they live in `docs/`, not the repo root.
- Guides are numbered `NN-topic.md`; keep numbering when adding one.
- Code comments cite doc sections (e.g. "docs/api.md #119", "security.md #9-#17"); keep those anchors stable.
- Some docs still describe the pre-Tauri Electron layout (for example `apps/desktop/src/main/auth` in the backend guide); when touching such a doc, correct it to `apps/desktop/src-tauri/src/...`.
- Commit docs-only changes with type `docs` ([git-commit-and-pr](../git-commit-and-pr/SKILL.md)); docs that accompany a feature go in the same change as the feature.
- Do not create README/summary files nobody asked for.

## Examples

Illustrative env-reference row for a new setting:

```markdown
| `CHAT_RATE_PER_MINUTE` | Messages per member per minute. | `30` | - | no | `index.ts:NN` |
```

## Checklist

- [ ] Correct canonical home; no duplicate doc created.
- [ ] Every command, path, version and env var verified in the repo.
- [ ] Unknowns marked `TODO: confirm`.
- [ ] No secrets, personal data or machine-specific paths.
- [ ] Section anchors referenced from code still valid.
- [ ] Illustrative examples labelled.

## Common pitfalls

- Documenting intended behaviour as current behaviour.
- Copying commands from memory (e.g. claiming `pnpm lint` runs ESLint; it currently runs nothing - TODO: confirm).
- Leaving the old Electron paths in a section you edited.
- Writing marketing prose in engineering docs.

## Handoff notes

`docs-writer` receives handoffs listing changed contracts. Record in the [handoff](../../handoff/HANDOFF_TEMPLATE.md) which docs were updated and which still need owners' confirmation (each `TODO: confirm`).
