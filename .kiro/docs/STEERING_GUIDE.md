# Steering guide

Steering files are Markdown documents in [../steering/](../steering/) that give Kiro persistent knowledge about CONFLUX: what the product is, the stack, the layout, and the rules.

## Files in this workspace

| File | What it covers |
| --- | --- |
| [product.md](../steering/product.md) | What CONFLUX is and is not; core concepts |
| [tech.md](../steering/tech.md) | Stack and verified commands |
| [structure.md](../steering/structure.md) | Monorepo layout and where things go |
| [coding-standards.md](../steering/coding-standards.md) | TypeScript/Rust conventions |
| [frontend-standards.md](../steering/frontend-standards.md) | Renderer rules (React, Tailwind 4, Radix, zustand, IPC bridge) |
| [api-conventions.md](../steering/api-conventions.md) | Fastify routes, envelope, errors, tenancy |
| [testing-standards.md](../steering/testing-standards.md) | Test naming, levels, commands |
| [security.md](../steering/security.md) | Non-negotiables and privileged-action flow |
| [accessibility.md](../steering/accessibility.md) | A11y requirements |
| [performance.md](../steering/performance.md) | Performance budgets and practices |
| [git-workflow.md](../steering/git-workflow.md) | Branches, commits, what agents must not do |
| [handoff-protocol.md](../steering/handoff-protocol.md) | How agents hand work to each other |

Each file declares its inclusion mode in front matter; open the file to see which one it uses.

## Inclusion modes

Front matter must be the very first bytes of the file (no blank line or BOM before the opening `---`).

| Mode | Front matter | Loaded when |
| --- | --- | --- |
| `always` | `inclusion: always` | Every interaction |
| `fileMatch` | `inclusion: fileMatch` + `fileMatchPattern: "apps/api/**/*.ts"` (string or array) | A matching file is in context |
| `manual` | `inclusion: manual` | You reference it in chat as `#name` (e.g. `#security`) |
| `auto` | `inclusion: auto` + `name` + `description` | Kiro decides the request matches the description |

Example (illustrative):

```markdown
---
inclusion: fileMatch
fileMatchPattern: ["apps/api/**/*.ts", "packages/db/**"]
---
# API conventions
...
```

## How agents get steering

Every custom agent in [../agents/](../agents/) lists `"file://.kiro/steering/**/*.md"` in its `resources`, so all steering files are available to it in addition to the default steering behaviour. Keep steering concise: everything you add is context every agent pays for.

## Relationship to CLAUDE.md / agents.md

Root `CLAUDE.md` and `agents.md` remain the source of truth for agent behaviour. Steering should summarise and point at them and at `docs/*.md`, not contradict them. When they conflict, follow the order in `agents.md`: security → architecture/contracts → product → UI → preference.

## Editing tips

- One topic per file; link to `docs/` for detail instead of copying it.
- Use repo-relative paths and real commands only; write `TODO: confirm` when unsure.
- After editing front matter, check the file still starts with `---` on line 1.

See also: [SKILLS_GUIDE.md](SKILLS_GUIDE.md), [TROUBLESHOOTING.md](TROUBLESHOOTING.md#steering-not-loading).
