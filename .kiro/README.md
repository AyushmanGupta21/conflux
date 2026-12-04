# CONFLUX — Kiro workspace configuration

> **Provenance.** This repository's Kiro workspace configuration was scaffolded with Claude by analyzing the existing CONFLUX codebase. It is intended for use and further validation in Kiro IDE. The presence of configuration files does not by itself represent historical Kiro usage or completed Kiro development work.

## 1. What this contains

| Folder | What it is |
|---|---|
| [steering/](steering/) | 12 steering files: persistent project knowledge (product, stack, structure, standards, security, handoffs). |
| [agents/](agents/) | 10 custom agents: one `orchestrator` and nine least-privilege specialists. |
| [skills/](skills/) | 28 project-specific skills (`<name>/SKILL.md`), loaded on demand. |
| [specs/](specs/) | Spec workflow README and three templates. No feature specs exist yet. |
| [hooks/](hooks/) | 4 hook files in the v1 JSON format (lint review, tests, docs, pre-commit review). |
| [settings/](settings/) | `mcp.json` with no MCP servers. |
| [handoff/](handoff/) | The agent handoff system: template, routing, playbook, checklists, illustrative examples. |
| [docs/](docs/) | Guides for maintaining and troubleshooting this configuration. |
| [prompts/](prompts/) | Reusable prompts for features, bug fixes, reviews, refactors and release notes. |

## 2. Purpose within CONFLUX

CONFLUX is a real-time multiplayer engineering workspace: a Tauri v2 (Rust) desktop app with a React renderer, a Fastify API, PostgreSQL with row-level security, NATS realtime events and Yjs collaborative editing (see [steering/product.md](steering/product.md) and [steering/tech.md](steering/tech.md)). This configuration gives Kiro the project's real conventions so AI-assisted work follows the same rules as the root [CLAUDE.md](../CLAUDE.md) and [agents.md](../agents.md): end-to-end changes across UI → IPC → Rust core → API → database, security by default, and verified results.

## 3. Using it with Kiro IDE

1. Open the repository root in Kiro and trust the workspace (custom agents and hooks in a workspace load only when it is trusted).
2. Steering loads automatically; skills are matched by their descriptions or invoked with `/<skill-name>`.
3. Pick an agent (or let the `orchestrator` delegate), and start from a prompt in [prompts/](prompts/).

Details: [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md).

## 4. Steering

Six files are `always` included (product, tech, structure, coding-standards, security, handoff-protocol). Four are `fileMatch` (frontend, API/IPC/DB, tests, accessibility), `performance` is `auto`, and `git-workflow` is `manual` (`#git-workflow` in chat). See [docs/STEERING_GUIDE.md](docs/STEERING_GUIDE.md).

## 5. Agents

`orchestrator` plans and delegates through Kiro sub-agents. `code-reviewer`, `security-auditor` and `frontend-architect` are read-only. Implementers can write only where their role needs to. No agent has a pre-approved shell command; secrets files (`.env*`, `*.pem`, `*.key`) are denied. See [docs/AGENTS_GUIDE.md](docs/AGENTS_GUIDE.md).

## 6. Skills

Each skill is a focused, CONFLUX-specific playbook (Purpose, When to use, Inputs, Procedure, Conventions, Examples, Checklist, Pitfalls, Handoff notes). Agents load only the skills listed in their `resources`. See [docs/SKILLS_GUIDE.md](docs/SKILLS_GUIDE.md).

## 7. Hooks

| Hook | Trigger | Default |
|---|---|---|
| [lint-on-save](hooks/lint-on-save.json) | `PostFileSave` | Agent review on; `pnpm lint` command off (no package defines a lint script yet) |
| [test-on-change](hooks/test-on-change.json) | `PostFileSave` | On; suggests the narrowest test command and asks before running |
| [update-docs-on-change](hooks/update-docs-on-change.json) | `PostFileSave` | On; reports docs that may need updating, never rewrites them |
| [pre-commit-review](hooks/pre-commit-review.json) | `Stop` | Off; an advisory Kiro review checkpoint, **not** a git pre-commit hook; never commits or pushes |

See [docs/HOOKS_GUIDE.md](docs/HOOKS_GUIDE.md).

## 8. Specs

Requirements (EARS) → Design → Tasks → Implementation → Verification, one folder per feature under `specs/<feature>/`. Start from [specs/_templates/](specs/_templates/). See [specs/README.md](specs/README.md) and [docs/SPECS_WORKFLOW.md](docs/SPECS_WORKFLOW.md).

## 9. Agent handoffs

Every transfer of work uses [handoff/HANDOFF_TEMPLATE.md](handoff/HANDOFF_TEMPLATE.md), routed by [handoff/AGENT_ROUTING.md](handoff/AGENT_ROUTING.md) and checked with the before/after checklists. The rules are in [steering/handoff-protocol.md](steering/handoff-protocol.md).

## 10. MCP

[settings/mcp.json](settings/mcp.json) defines no servers. Add servers only with `${VAR}` references for secrets (never literal credentials). See [docs/MCP_GUIDE.md](docs/MCP_GUIDE.md).

## 11. Extending the setup

Follow [docs/CONTRIBUTING_TO_KIRO_CONFIG.md](docs/CONTRIBUTING_TO_KIRO_CONFIG.md): keep facts verifiable against the repository, keep skill `name` equal to its folder, keep JSON valid, add new files to the index below, and prefer `TODO: confirm` over guessing.

## 12. Limitations and safety

- Formats follow the Kiro documentation available when this was written; items Kiro does not document are marked `TODO: confirm` (for example whether the IDE enforces `subagent/<name>` tool entries, and the JSON identifiers of File Create/Delete and Task Execution triggers, which are therefore not used).
- `pnpm lint` exists but currently runs no linter; lint enforcement is unconfirmed.
- Hooks with agent actions consume model requests on every matching save; disable them in their JSON (`"enabled": false`) if that is unwanted.
- Nothing here weakens the project's security rules: auth, policy, tenant isolation, approvals and secret handling in [steering/security.md](steering/security.md) apply to every agent.
- These files have been inspected for syntax and consistency but have not yet been exercised in Kiro IDE. See [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

## File index

All 83 files in `.kiro/`:

| File | Description |
|---|---|
| [README.md](README.md) | This file: overview, usage, provenance and the complete file index. |
| **Steering** | |
| [steering/accessibility.md](steering/accessibility.md) | fileMatch (renderer UI) — keyboard, focus, ARIA, contrast, reduced motion. |
| [steering/api-conventions.md](steering/api-conventions.md) | fileMatch (API, IPC, DB) — REST, IPC channel and migration conventions. |
| [steering/coding-standards.md](steering/coding-standards.md) | always — naming, types, error handling, logging, safe changes. |
| [steering/frontend-standards.md](steering/frontend-standards.md) | fileMatch (renderer) — React/zustand/Tailwind/Radix conventions. |
| [steering/git-workflow.md](steering/git-workflow.md) | manual — commits, branches, PRs and safe git operations. |
| [steering/handoff-protocol.md](steering/handoff-protocol.md) | always — when and how agents hand work to each other. |
| [steering/performance.md](steering/performance.md) | auto — rendering, bundle, API latency, database and measurement. |
| [steering/product.md](steering/product.md) | always — what CONFLUX is, users, features, goals and non-goals. |
| [steering/security.md](steering/security.md) | always — secrets, auth, tenancy, untrusted input, privileged actions. |
| [steering/structure.md](steering/structure.md) | always — repository layout, naming, and where new code belongs. |
| [steering/tech.md](steering/tech.md) | always — stack, versions, architecture, commands, testing and deployment. |
| [steering/testing-standards.md](steering/testing-standards.md) | fileMatch (tests) — Vitest, Playwright and cargo test conventions. |
| **Agents** | |
| [agents/backend-engineer.json](agents/backend-engineer.json) | CONFLUX backend and contract engineer. |
| [agents/code-reviewer.json](agents/code-reviewer.json) | Read-only CONFLUX code reviewer. |
| [agents/debugger.json](agents/debugger.json) | CONFLUX debugger. |
| [agents/docs-writer.json](agents/docs-writer.json) | CONFLUX documentation writer. |
| [agents/frontend-architect.json](agents/frontend-architect.json) | Read-only CONFLUX renderer architect. |
| [agents/orchestrator.json](agents/orchestrator.json) | CONFLUX lead/coordinator. |
| [agents/refactor-specialist.json](agents/refactor-specialist.json) | CONFLUX refactoring specialist. |
| [agents/security-auditor.json](agents/security-auditor.json) | Read-only CONFLUX security auditor. |
| [agents/test-engineer.json](agents/test-engineer.json) | CONFLUX test engineer. |
| [agents/ui-implementer.json](agents/ui-implementer.json) | CONFLUX renderer implementer. |
| **Skills** | |
| [skills/api-design/SKILL.md](skills/api-design/SKILL.md) | Designs and implements CONFLUX REST endpoints in apps/api (Fastify 5 + fastify-type-provider-zod + zod) — <feature>Routes.ts modules under /api/v1, strict zod params/query/body, authenticate + resolveTenant guards, withTenant (Postgres RLS) + requireProjectAccess with @conflux/permissions, the ok() success envelope, ApiError codes, idempotency-key on creates, cursor pagination, rate limits, and outbox events for realtime — registered in both src/server.ts and src/testing/harness.ts with *.int.test.ts coverage. |
| [skills/api-integration/SKILL.md](skills/api-integration/SKILL.md) | Wires a CONFLUX feature end to end across process and network boundaries — React renderer store → bridge/confluxApi.ts (window.conflux.*) → typed IPC channel in packages/ipc (zod schemas, IpcResult) → Rust handler in apps/desktop/src-tauri (Registry, strict serde, policy, TeamClient) → REST API in apps/api → realtime event back to the renderer. |
| [skills/auth-and-session/SKILL.md](skills/auth-and-session/SKILL.md) | Change or review CONFLUX sign-in, sessions and token handling end to end - OIDC via openid-client (Keycloak locally, WorkOS planned for production), API-minted ES256 access tokens (jose), refresh-token rotation with family revocation, the `authenticate` gate, realtime session checks, and the desktop's system-browser + conflux://auth/callback flow with DPAPI-encrypted refresh tokens. |
| [skills/ci-cd-pipeline/SKILL.md](skills/ci-cd-pipeline/SKILL.md) | Understand, run locally and safely change CONFLUX's GitHub Actions pipelines - ci.yml (quality, Windows desktop job with renderer tests, cargo test/build and IPC channel parity, backend job with Postgres/Keycloak/NATS, renderer build, Windows Playwright E2E, NSIS package smoke test, security scans), lint-typecheck.yml, and the tag-driven release.yml (signing, updater manifest, SBOM, checksums, provenance, draft release). |
| [skills/code-review/SKILL.md](skills/code-review/SKILL.md) | Review a CONFLUX change set for correctness, end-to-end completeness and contract consistency across renderer, typed IPC (packages/ipc), the Tauri Rust core, the Fastify API, Postgres/Drizzle migrations and realtime events, plus tests and docs. |
| [skills/database-schema-design/SKILL.md](skills/database-schema-design/SKILL.md) | Designs CONFLUX database changes — server PostgreSQL 16 schema in packages/db (hand-written raw SQL migrations NNNN_snake_name.sql as the DDL source of truth, Drizzle ORM typed tables in src/schema.ts, prefixed ULID ids via newId(), organization_id on every tenant row with FORCE ROW LEVEL SECURITY tenant_isolation policies, guarded grants for conflux_app/conflux_worker, purposeful indexes and CHECK constraints) and the desktop's local SQLite migrations in apps/desktop/src-tauri. |
| [skills/debugging-playbook/SKILL.md](skills/debugging-playbook/SKILL.md) | Systematically reproduce, localise and fix CONFLUX defects across the Tauri desktop (React renderer, typed IPC, Rust core), the Fastify API, Postgres, NATS realtime and the Playwright E2E harness, using the repo's real diagnostics (request_id in API errors, RUST_LOG/env_logger, CONFLUX_E2E_APP_LOG_DIR, CONFLUX_E2E_API_LOG, CONFLUX_E2E_API_URL, tauriDiag.mjs, e2e-summary.mjs). |
| [skills/dependency-upgrade/SKILL.md](skills/dependency-upgrade/SKILL.md) | Add, upgrade or remove dependencies in CONFLUX safely - pnpm 9 workspace packages with pnpm-lock.yaml discipline (frozen lockfile in CI, never accidental lockfile churn), Rust crates in apps/desktop/src-tauri/Cargo.toml with Cargo.lock, and the supply-chain scripts (pnpm audit:deps, scan:licenses, review:native, generate:sbom). |
| [skills/documentation-writing/SKILL.md](skills/documentation-writing/SKILL.md) | Write or update CONFLUX documentation so it stays the source of truth - canonical docs in docs/ (architecture, api, database, security, desktop, collaboration, agent-system, context-engine, ui-ux, deployment, tasks, roadmap), engineer guides in docs/guides/NN-*.md, operations docs in docs/ops/ (env-reference, runbook, production-deployment, workos-switch), and plans in docs/plans/. |
| [skills/error-handling-and-logging/SKILL.md](skills/error-handling-and-logging/SKILL.md) | Apply CONFLUX's error and logging contracts across all layers - API `ApiError(code, message, details?)` with the stable code-to-HTTP map and `{ error, request_id }` bodies, the Rust `IpcError` / `IpcResult` that never throws across the bridge, the renderer's `IpcResult {ok,data}\|{ok:false,error}` handling, Fastify logger redaction with request_id/trace_id, env_logger in the Rust core, and secret redaction before anything leaves the device. |
| [skills/frontend-accessibility-audit/SKILL.md](skills/frontend-accessibility-audit/SKILL.md) | Audits and fixes accessibility in the CONFLUX desktop renderer — keyboard operation, visible focus, accessible names on icon-only buttons, Radix dialog focus trap/restore, tree/list roles, aria-live regions, colour-not-alone status, contrast in dark and light themes, and reduced motion — against docs/ui-ux.md §63–§72 and tests/accessibility.e2e.spec.ts. |
| [skills/frontend-animation-and-motion/SKILL.md](skills/frontend-animation-and-motion/SKILL.md) | Adds purposeful, restrained motion to the CONFLUX desktop renderer using the tokenised CSS motion system (--duration-*/--ease-* in styles/tokens.css, animate-* and transition-ui utilities in styles.css, motion/motionTokens.ts), the app reduced-motion preference (motion/useMotionStore.ts → data-motion on <html>), and the Full/Lite/Off agent-edit playback (editor/editorAnimation.ts). |
| [skills/frontend-component-design/SKILL.md](skills/frontend-component-design/SKILL.md) | Designs and builds React components for the CONFLUX desktop renderer (apps/desktop/src/renderer/src) from the existing shadcn-style primitives in components/ui, Radix, Tailwind token utilities and Lucide icons, with every state covered (normal, loading, empty, error, disabled, success, keyboard/focus) and stable data-testid hooks. |
| [skills/frontend-design-system/SKILL.md](skills/frontend-design-system/SKILL.md) | Maintains and extends the CONFLUX renderer design system — shadcn-style primitives in apps/desktop/src/renderer/src/components/ui built on Radix + class-variance-authority + cn(), the components/ui/index.ts barrel, token-backed variants, and the canonical guide docs/guides/11-design-system.md / docs/ui-ux.md. |
| [skills/frontend-forms-and-validation/SKILL.md](skills/frontend-forms-and-validation/SKILL.md) | Builds forms in the CONFLUX desktop renderer without a form library — controlled React state, Input/Textarea/Label/FieldHint/FieldError/Select primitives, client-side checks that mirror the zod IPC request schema and the API limit, submit-in-flight and server-error handling via IpcResult. |
| [skills/frontend-performance-optimization/SKILL.md](skills/frontend-performance-optimization/SKILL.md) | Finds and fixes renderer performance problems in the CONFLUX desktop app — long lists (@tanstack/react-virtual), zustand selector re-renders, memoised rows, capped in-memory collections, Monaco/xterm cost, expensive animation on slow machines, and IPC chattiness — and verifies with the in-app benchmark suite (performance:runBenchmarks) and tests/performanceBenchmarks.e2e.spec.ts. |
| [skills/frontend-responsive-layout/SKILL.md](skills/frontend-responsive-layout/SKILL.md) | Makes CONFLUX desktop renderer layouts adapt to window size, resizable panels, narrow side bars, density and zoom — using react-resizable-panels via components/ui/resizable, min/max panel sizes, persisted layouts in workbenchStore, and overflow/truncation rules. |
| [skills/frontend-routing-and-navigation/SKILL.md](skills/frontend-routing-and-navigation/SKILL.md) | Adds or changes navigation in the CONFLUX desktop renderer, which has NO URL router — views are selected through workbench/workbenchStore.ts (SideBarView / ActivityItem unions, activate, showSidebarView, editor-group pages), surfaced via ActivityBar.tsx, SideBar.tsx, command palette commands (palette/commandRegistry.ts), keyboard shortcuts (shortcuts/shortcutRegistry.ts, ShortcutsDialog.tsx) and an allowlisted conflux:// deep-link path in Rust (domains/deeplink.rs). |
| [skills/frontend-state-management/SKILL.md](skills/frontend-state-management/SKILL.md) | Designs renderer state for the CONFLUX desktop app with zustand v5 stores (<feature>Store.ts), pure tested model functions (<feature>Model.ts), IPC-backed loading/error flags, event subscriptions that return unsubscribe functions, and best-effort localStorage persistence. |
| [skills/frontend-styling-and-theming/SKILL.md](skills/frontend-styling-and-theming/SKILL.md) | Styles CONFLUX renderer UI with Tailwind CSS v4 utilities mapped onto runtime CSS-variable design tokens (styles/tokens.css → styles.css @theme inline), dark/light themes via data-theme, density via data-density, and cn()/class-variance-authority for variants. |
| [skills/frontend-testing/SKILL.md](skills/frontend-testing/SKILL.md) | Tests CONFLUX desktop renderer work — Vitest unit tests for pure <feature>Model.ts logic and zustand stores with a mocked window.conflux bridge (node environment, no DOM rendering), typecheck, and Playwright E2E specs (apps/desktop/tests/*.e2e.spec.ts) that launch the real Tauri build via helpers/launchApp.ts and, for team features, a local API via helpers/backend.ts (CONFLUX_E2E_BACKEND=1). |
| [skills/git-commit-and-pr/SKILL.md](skills/git-commit-and-pr/SKILL.md) | Prepare focused CONFLUX commits and pull requests - Conventional Commits per commitlint.config.cjs (types build, chore, ci, docs, feat, fix, perf, refactor, revert, style, test; scopes like projects, chat, api, ui, e2e, desktop, team), feature branches off main, staged-file hygiene (no secrets, no accidental lockfile churn, no unrelated files), and PR descriptions that report Implemented / Files / Tests / Security / Known limitations / Next dependency. |
| [skills/handoff-writing/SKILL.md](skills/handoff-writing/SKILL.md) | Write a complete, honest CONFLUX agent handoff using .kiro/handoff/HANDOFF_TEMPLATE.md (16 sections from Task Information to Final Status) - facts only, repo-relative paths, every verification command marked run/not run with quoted results, layers touched vs. |
| [skills/refactoring/SKILL.md](skills/refactoring/SKILL.md) | Restructure CONFLUX code without changing behaviour - TypeScript (renderer, packages, API) and Rust (Tauri core) - while preserving the typed IPC contract, API envelopes, database schema and security boundaries, keeping diffs focused and proven by existing tests. |
| [skills/security-review/SKILL.md](skills/security-review/SKILL.md) | Perform a focused security review of a CONFLUX change against the project's non-negotiables - renderer isolation (Tauri capabilities, CSP, withGlobalTauri false), typed IPC validation, filesystem confinement (fs/pathsafe), process and shell safety, env filtering, SSRF guard, policy evaluation and approvals, prompt boundary for untrusted content, secret storage (DPAPI) and redaction, API authn/authz with RLS, logging redaction, and release/signing hygiene. |
| [skills/spec-writing/SKILL.md](skills/spec-writing/SKILL.md) | Turn a CONFLUX feature request into a reviewed spec folder .kiro/specs/<feature>/ with requirements.md (user stories + EARS acceptance criteria), design.md (every affected layer - renderer, typed IPC, Tauri core, API, Postgres/RLS, realtime, security, docs - with real paths and contracts) and tasks.md (small ordered tasks with owner agent, files and verification command), filled from the templates in .kiro/specs/_templates/. |
| [skills/writing-e2e-tests/SKILL.md](skills/writing-e2e-tests/SKILL.md) | Write Playwright E2E specs for the real CONFLUX Tauri desktop app - apps/desktop/tests/*.e2e.spec.ts attaching over CDP to WebView2 via helpers/launchApp.ts, with isolated data dirs, optional local backend (CONFLUX_E2E_BACKEND=1, startApi on a per-spec port, Keycloak test users, signInThroughUi / signInProgrammatically), and data-testid selectors. |
| [skills/writing-unit-tests/SKILL.md](skills/writing-unit-tests/SKILL.md) | Write fast, deterministic unit and integration tests for CONFLUX using the repo's real setups - Vitest for renderer models (colocated *.test.ts, node environment), packages (ipc contract tests, permissions, config), API/DB unit tests (*.unit.test.ts) and Postgres integration tests (*.int.test.ts with the createHarness helper against conflux_test), and Rust #[cfg(test)] / domain tests.rs via cargo test. |
| **Specs** | |
| [specs/README.md](specs/README.md) | How spec-driven work is organised; no feature specs exist yet. |
| [specs/_templates/design.template.md](specs/_templates/design.template.md) | Template for `design.md`: architecture, contracts, data flow, security, testing strategy. |
| [specs/_templates/requirements.template.md](specs/_templates/requirements.template.md) | Template for `requirements.md`: user stories, EARS requirements, measurable acceptance criteria. |
| [specs/_templates/tasks.template.md](specs/_templates/tasks.template.md) | Template for `tasks.md`: phased tasks, dependencies, verification and completion checklist. |
| **Hooks** | |
| [hooks/lint-on-save.json](hooks/lint-on-save.json) | `PostFileSave` — On saving a TypeScript/TSX file under apps/ or packages/, an agent reviews the saved file against .kiro/steering/coding-standards.md and reports issues; `PostFileSave` (disabled) — DISABLED until a lint script is confirmed. |
| [hooks/pre-commit-review.json](hooks/pre-commit-review.json) | `Stop` (disabled) — Advisory pre-commit checklist that runs when the agent finishes its turn (Stop trigger). |
| [hooks/test-on-change.json](hooks/test-on-change.json) | `PostFileSave` — On saving a TypeScript/TSX or Rust source file under apps/ or packages/, an agent finds the related test and states the narrowest verified command to run. |
| [hooks/update-docs-on-change.json](hooks/update-docs-on-change.json) | `PostFileSave` — On saving an API route file, the IPC channel/event contract, the Drizzle schema or a SQL migration, an agent assesses whether docs/api.md, docs/guides/03-ipc-guide.md or docs/database.md need updating and proposes edits. |
| **Settings** | |
| [settings/mcp.json](settings/mcp.json) | Workspace MCP server configuration; intentionally empty (`{"mcpServers": {}}`). |
| **Handoff** | |
| [handoff/AGENT_ROUTING.md](handoff/AGENT_ROUTING.md) | Which agent owns what, routing of requests, parallel vs sequential work. |
| [handoff/CHECKLIST_AFTER_HANDOFF.md](handoff/CHECKLIST_AFTER_HANDOFF.md) | What the receiving agent must verify before continuing. |
| [handoff/CHECKLIST_BEFORE_HANDOFF.md](handoff/CHECKLIST_BEFORE_HANDOFF.md) | What the sending agent must complete before handing off. |
| [handoff/HANDOFF_TEMPLATE.md](handoff/HANDOFF_TEMPLATE.md) | The 16-section handoff document every agent fills in when passing work on. |
| [handoff/README.md](handoff/README.md) | Overview of the agent handoff system. |
| [handoff/SPAWN_PLAYBOOK.md](handoff/SPAWN_PLAYBOOK.md) | Step-by-step delegation to a specialist sub-agent and integrating its result. |
| [handoff/examples/debugger-to-implementer.md](handoff/examples/debugger-to-implementer.md) | Illustrative example: debugger → backend-engineer. |
| [handoff/examples/frontend-to-backend.md](handoff/examples/frontend-to-backend.md) | Illustrative example: frontend-architect → backend-engineer. |
| [handoff/examples/implementer-to-reviewer.md](handoff/examples/implementer-to-reviewer.md) | Illustrative example: backend-engineer → code-reviewer. |
| **Docs** | |
| [docs/AGENTS_GUIDE.md](docs/AGENTS_GUIDE.md) | Custom agent configuration, permissions and delegation. |
| [docs/CONTRIBUTING_TO_KIRO_CONFIG.md](docs/CONTRIBUTING_TO_KIRO_CONFIG.md) | Rules for changing this configuration. |
| [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md) | Opening CONFLUX in Kiro and using this configuration. |
| [docs/HOOKS_GUIDE.md](docs/HOOKS_GUIDE.md) | Hook JSON format, triggers, matchers, safety and debugging. |
| [docs/MCP_GUIDE.md](docs/MCP_GUIDE.md) | Workspace vs user MCP configuration, env vars and security. |
| [docs/SKILLS_GUIDE.md](docs/SKILLS_GUIDE.md) | Skill format, discovery and maintenance. |
| [docs/SPECS_WORKFLOW.md](docs/SPECS_WORKFLOW.md) | Requirements → Design → Tasks → Implementation → Verification. |
| [docs/STEERING_GUIDE.md](docs/STEERING_GUIDE.md) | Steering inclusion modes and how to add steering files. |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | Fixes for steering, skills, agents, delegation, hooks, MCP and path problems. |
| **Prompts** | |
| [prompts/bugfix.md](prompts/bugfix.md) | Reusable prompt: root-cause bug fix with regression test. |
| [prompts/code-review.md](prompts/code-review.md) | Reusable prompt: correctness, architecture, security and test review. |
| [prompts/new-feature.md](prompts/new-feature.md) | Reusable prompt: spec-driven new feature. |
| [prompts/refactor.md](prompts/refactor.md) | Reusable prompt: behaviour-preserving refactor. |
| [prompts/release-notes.md](prompts/release-notes.md) | Reusable prompt: release notes from verified git history only. |
