# Agents guide

CONFLUX defines ten custom agents in [../agents/](../agents/): one coordinator and nine specialists. Each is a JSON file `.kiro/agents/<name>.json` whose `name` equals the file stem.

## The agents

| Agent | Tools | Writes pre-approved | Shell | Use for |
| --- | --- | --- | --- | --- |
| [orchestrator](../agents/orchestrator.json) | read, write, subagent | `.kiro/specs/**`, `.kiro/handoff/log/**` | none | Cross-layer work: plan, delegate, integrate |
| [frontend-architect](../agents/frontend-architect.json) | read | none (writes denied) | denied | Renderer design, IPC contract needs |
| [ui-implementer](../agents/ui-implementer.json) | read, write | `apps/desktop/src/renderer/**` | none | Components, stores, styling, renderer tests |
| [backend-engineer](../agents/backend-engineer.json) | read, write | `apps/api/**`, `packages/**`, `apps/desktop/src-tauri/src/**` | none | API routes, migrations, IPC schemas, Tauri commands |
| [test-engineer](../agents/test-engineer.json) | read, write, shell | test files only | ask (pnpm, cargo test, parity check); destructive git/rm/install denied | Writing and running tests |
| [code-reviewer](../agents/code-reviewer.json) | read | none (writes denied) | denied | Read-only review with file:line findings |
| [security-auditor](../agents/security-auditor.json) | read | none (writes denied) | denied | Read-only security audit; never claims fixes |
| [docs-writer](../agents/docs-writer.json) | read, write | `docs/**`, `**/*.md` | none | Keeping docs in sync with code |
| [debugger](../agents/debugger.json) | read, write, shell | none (every write prompts) | ask; destructive denied | Reproduce, find root cause; fixes only when assigned |
| [refactor-specialist](../agents/refactor-specialist.json) | read, write | none (every write prompts) | none | Behaviour-preserving restructuring |

Every agent denies writes to `**/.env*`, `**/*.pem`, `**/*.key` and denies reading `.env`/`.env.local`/key files. Implementers also deny writing `pnpm-lock.yaml`. No agent has `"*"` or `"@builtin"` tools, and there are no shell `allow` rules anywhere.

Routing and ownership: [../handoff/AGENT_ROUTING.md](../handoff/AGENT_ROUTING.md).

## Fields used

Only documented fields are used: `name`, `description`, `prompt` (inline), `tools`, `resources`, `permissions`, `welcomeMessage`. Not used: `model` (left to your Kiro default — `TODO: confirm` model IDs before pinning one), `mcpServers`, `includeMcpJson`, `hooks`, `excludedTools`. Never use the legacy CLI 2.x fields `allowedTools`, `toolsSettings`, `toolAliases`, `keyboardShortcut`.

`resources` always include `file://.kiro/steering/**/*.md` and `file://.kiro/handoff/HANDOFF_TEMPLATE.md`, plus the relevant `skill://.kiro/skills/<name>/SKILL.md` paths ([SKILLS_GUIDE.md](SKILLS_GUIDE.md)). Paths are relative to the workspace root.

## Permissions model

```json
{ "capability": "fs_write", "match": ["apps/desktop/src/renderer/**"], "effect": "allow" }
```

- Capabilities used: `fs_read`, `fs_write`, `shell`, `subagent`.
- Effects: `allow`, `ask`, `deny`. Priority is **deny > ask > allow**. A call matching no rule prompts you.
- File patterns: `*` within a path segment, `**` across segments. Shell patterns: `*` matches any characters.
- Because `ask` beats `allow`, the configs never add a catch-all `ask` on `**` — it would cancel the scoped `allow` rules. Unmatched paths already prompt.

## Sub-agents

- Only `orchestrator` has the `subagent` tool. It lists `subagent/<name>` for each of the nine specialists (documented for CLI V3; IDE enforcement of this syntax is `TODO: confirm`) and a `subagent` permission rule allowing exactly those nine names.
- Sub-agents have isolated context and return their final response to the parent; they can run in parallel. With workflows enabled, delegations appear under Workflows.
- In the IDE every sub-agent tool call is checked against both the parent's and the sub-agent's permissions; deny wins. A spawned `code-reviewer` therefore stays read-only.
- Full procedure: [../handoff/SPAWN_PLAYBOOK.md](../handoff/SPAWN_PLAYBOOK.md).

## Prompt structure

Each inline prompt has: ROLE, RULES (CLAUDE.md/agents.md, steering, security, honesty about tests), RESPONSIBILITIES, SCOPE, BOUNDARIES, EXPECTED OUTPUT, DEFINITION OF DONE. Every agent ends with a filled [../handoff/HANDOFF_TEMPLATE.md](../handoff/HANDOFF_TEMPLATE.md).

## Changing an agent

See [CONTRIBUTING_TO_KIRO_CONFIG.md](CONTRIBUTING_TO_KIRO_CONFIG.md). Agent not showing up? See [TROUBLESHOOTING.md](TROUBLESHOOTING.md#custom-agents-not-appearing).
