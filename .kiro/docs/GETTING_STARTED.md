# Getting started with the CONFLUX Kiro workspace

This `.kiro/` folder configures Kiro for the CONFLUX monorepo: a real-time multiplayer engineering workspace where humans and AI coding agents work around one persistent project state (pnpm + Turborepo; `apps/desktop` = Tauri v2 Rust core + React renderer; `apps/api` = Fastify 5; `packages/*` = ipc, db, permissions, agent-sdk, tool-sdk, config).

The configuration was prepared with Claude for future use in Kiro. Nothing in it records a previous Kiro run; examples are illustrative.

## What is here

```text
.kiro/
├── steering/   project rules loaded into agent context        → STEERING_GUIDE.md
├── skills/     on-demand playbooks (/name or skill:// resource)  → SKILLS_GUIDE.md
├── agents/     10 custom agents (orchestrator + 9 specialists)   → AGENTS_GUIDE.md
├── hooks/      file-save and turn-end automations                → HOOKS_GUIDE.md
├── specs/      Requirements → Design → Tasks per feature         → SPECS_WORKFLOW.md
├── prompts/    reusable prompt starters
├── settings/   mcp.json (empty by default)                       → MCP_GUIDE.md
├── handoff/    handoff template, routing, checklists, examples
└── docs/       these guides
```

## The contracts that still apply

The repository-root `CLAUDE.md` and `agents.md` are the existing agent contracts for CONFLUX. Every Kiro agent here is instructed to follow them. Key points: understand → plan → act → verify → report; never invent APIs/IPC/DB shapes that exist; security is non-negotiable; never claim tests passed without results.

## First session

1. Open the repository root in Kiro and trust the workspace if prompted (custom agents and hooks from a workspace may need trust — `TODO: confirm` the exact prompt).
2. Read [STEERING_GUIDE.md](STEERING_GUIDE.md) and skim [../steering/product.md](../steering/product.md), [../steering/tech.md](../steering/tech.md), [../steering/structure.md](../steering/structure.md).
3. Pick an agent: for anything that spans layers use `orchestrator`; for a focused task pick the specialist from [../handoff/AGENT_ROUTING.md](../handoff/AGENT_ROUTING.md). See [AGENTS_GUIDE.md](AGENTS_GUIDE.md).
4. For a new feature, start a spec: copy the templates from [../specs/_templates/](../specs/_templates/) as described in [SPECS_WORKFLOW.md](SPECS_WORKFLOW.md), or start from [../prompts/new-feature.md](../prompts/new-feature.md).
5. Review which hooks are enabled in [../hooks/](../hooks/) ([HOOKS_GUIDE.md](HOOKS_GUIDE.md)). By default: save-time review and test suggestions are on; `pnpm lint` and the pre-commit review are off.
6. Add MCP servers only if you need them ([MCP_GUIDE.md](MCP_GUIDE.md)).

## Verification commands agents may suggest

All of these exist in the repository's `package.json` files / scripts:

| Purpose | Command |
| --- | --- |
| Typecheck all | `pnpm typecheck` |
| Unit tests all | `pnpm test` |
| Per package | `pnpm --filter @conflux/desktop test`, `pnpm --filter @conflux/api test`, `pnpm --filter @conflux/db test`, `pnpm --filter @conflux/ipc test` |
| Desktop typecheck | `pnpm --filter @conflux/desktop typecheck` |
| Rust core | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` |
| IPC parity | `node apps/desktop/scripts/check-channel-parity.mjs --strict` |
| Integration | `pnpm test:integration` (needs `pnpm infra:up` and a migrated test DB) |
| E2E | `pnpm test:e2e` (needs `pnpm --filter @conflux/desktop build:e2e` and `CONFLUX_E2E_EXE`; backend specs need `CONFLUX_E2E_BACKEND=1`) |
| Security | `pnpm scan:secrets`, `pnpm audit:deps` |
| Lint | `pnpm lint` exists but currently does nothing (no package lint scripts) — `TODO: confirm` |

Agents always ask before running shell commands; no shell command is pre-approved.

## Next

- Changing this configuration: [CONTRIBUTING_TO_KIRO_CONFIG.md](CONTRIBUTING_TO_KIRO_CONFIG.md)
- Something not working: [TROUBLESHOOTING.md](TROUBLESHOOTING.md)
