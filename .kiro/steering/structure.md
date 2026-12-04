---
inclusion: always
---

# CONFLUX — Repository Structure

Map of where things live and where new code belongs. Deeper map: [docs/project-status.md §2](../../docs/project-status.md).

## Tree (abridged, ~3 levels)

```text
.
├── CLAUDE.md, agents.md          # existing agent contracts (read first)
├── package.json, pnpm-workspace.yaml, turbo.json, tsconfig.base.json
├── .github/workflows/            # ci.yml, lint-typecheck.yml, release.yml
├── apps/
│   ├── api/                      # @conflux/api — Fastify server
│   │   ├── src/                  # feature folders + app.ts, server.ts, envelope.ts, errors.ts, idempotency.ts, pagination.ts
│   │   └── scripts/              # loadTest.ts, eventThroughput.ts, operator.ts
│   └── desktop/                  # @conflux/desktop — Tauri v2 app
│       ├── src/renderer/src/     # React renderer (feature folders)
│       ├── src-tauri/            # Rust core: src/, migrations/ (SQLite), capabilities/, tauri.conf.json
│       ├── tests/                # Playwright *.e2e.spec.ts + helpers/ + fixtures/
│       └── scripts/              # check-channel-parity.mjs, smoke-release.mjs, release-config.mjs, …
├── packages/
│   ├── ipc/                      # @conflux/ipc — channel + event zod contracts, IpcResult
│   ├── db/                       # @conflux/db — Drizzle schema, ids, migrate CLI; migrations/*.sql
│   ├── permissions/              # @conflux/permissions — roles, canInProject/canInOrg
│   ├── config/                   # @conflux/config — validated server config
│   ├── agent-sdk/, tool-sdk/     # agent identity/intent/capability and tool definition/audit/provenance types
│   └── tsconfig/                 # shared base.json
├── infra/compose/                # local docker-compose (postgres, redis, nats, keycloak) + init.sql + realm
├── infra/production/             # api.Dockerfile, Caddyfile, docker-compose.prod.yml, nats.conf, env.example
├── scripts/                      # scan-secrets, audit-dependencies, scan-licenses, generate-sbom, review-native-deps, sign-artifacts, ops/
└── docs/                         # canonical docs, guides/, ops/, plans/, research/
```

## Directory responsibilities

| Area | Responsibility |
|---|---|
| `apps/desktop/src/renderer/src/<feature>/` | UI + zustand store + pure model for one feature (account, agent, agentsMap, audit, chat, collaboration, editor, git, onboarding, palette, people, team, terminal, workbench, verification, …) |
| `…/renderer/src/components/ui/` | shadcn-style primitives over Radix; `components/ErrorBoundary.tsx` |
| `…/renderer/src/bridge/` | `confluxApi.ts` (the only renderer → Rust surface), `transport.ts`, `global.d.ts` |
| `…/renderer/src/workbench/` | Shell: `Workbench.tsx`, ActivityBar, SideBar, StatusBar, EditorArea, PanelArea, `workbenchStore.ts` (views/navigation) |
| `…/renderer/src/palette/` | Command palette, `commandRegistry.ts` |
| `…/renderer/src/styles/`, `motion/`, `lib/` | `tokens.css`; motion tokens + `useMotionStore.ts`; `cn.ts`, `format.ts` |
| `apps/desktop/src-tauri/src/ipc/` | Bridge registry (`mod.rs`) and per-channel desktop policy (`policy.rs`) |
| `…/src-tauri/src/domains/` | One module per domain (agent, auth, cloud, team, model, policy, security, git, terminal, context, coordination, verification, mcp, …); each exposes `register(r: &mut Registry)` wired in `domains/mod.rs` |
| `…/src-tauri/src/services/` | Cross-cutting: audit, http, process, redact, secrets (DPAPI), ssrf, tasks |
| `…/src-tauri/src/fs/` | Path safety (`pathsafe.rs`), mutation, watcher |
| `…/src-tauri/src/db/`, `migrations/` | Local SQLite access and ordered migrations (`index.txt` lists them) |
| `apps/api/src/<feature>/` | admin, agents, auth, authz, chat, collab, events, maintenance, metrics, plugins, projects, realtime, routes, tasks, testing |

## Important files

`packages/ipc/src/channels.ts` (every IPC contract) · `packages/ipc/src/events.ts` · `packages/ipc/src/result.ts` · `apps/desktop/src-tauri/src/error.rs` (`IpcError`) · `apps/desktop/src-tauri/capabilities/default.json` · `apps/api/src/server.ts` and `apps/api/src/testing/harness.ts` (route registration) · `apps/api/src/authz/access.ts` (`withTenant`, `requireProjectAccess`) · `apps/api/src/events/eventStore.ts` · `packages/db/src/schema.ts` · `packages/db/src/ids.ts`.

## Naming

- Renderer components `PascalCase.tsx`; stores `<feature>Store.ts` exporting `use<Feature>Store`; pure logic `<feature>Model.ts`; tests colocated `*.test.ts`.
- API route modules `<feature>Routes.ts` exporting `<feature>Routes(deps)`; tests `*.unit.test.ts` / `*.int.test.ts`.
- IPC channels `domain:action` (camelCase action, e.g. `team:listChat`); events likewise (e.g. `workspace:fileChanged`).
- Rust modules `snake_case.rs`; tests in `#[cfg(test)]` modules or sibling `tests.rs`.
- SQL migrations `NNNN_snake_case.sql`, never renumbered or edited after merge.
- IDs: `<prefix>_<ULID>` via `newId(kind)` (e.g. `cht_…`).

## Module organisation and imports

- Workspace packages are imported by name: `@conflux/ipc`, `@conflux/db`, `@conflux/permissions`, `@conflux/config`, `@conflux/agent-sdk`, `@conflux/tool-sdk`. Never deep-import another package's internals via relative paths.
- No path aliases: renderer and API use relative imports within an app.
- Heavy renderer modules (Monaco, rarely used dialogs) are loaded with dynamic `import()`.
- Components never call `window.conflux` directly when a store owns that data; stores call the bridge.

## Data flow

```text
Component → store action → window.conflux.<domain>.<action>() → Rust handler → services / SQLite / API
API write → withTenant tx → queueEvent (outbox) → NATS → realtime WS → Rust → IPC event → store refetch
```

## Where new functionality belongs

| Change | Location |
|---|---|
| New renderer feature | `renderer/src/<feature>/` (View `.tsx` + `Store.ts` + `Model.ts` + tests); register commands in `palette/commandRegistry.ts` |
| New UI primitive | Only if no existing one fits: `components/ui/` |
| New renderer → native capability | `packages/ipc` channel → Rust `domains/<domain>` handler + policy → `bridge/confluxApi.ts` → parity check |
| New shared/server behaviour | `apps/api/src/<feature>/<feature>Routes.ts`, registered in `server.ts` **and** `testing/harness.ts` |
| Schema change | New `packages/db/migrations/NNNN_name.sql` + `schema.ts` (+ RLS policy) |
| Cross-cutting native service | `src-tauri/src/services/` |

Contract details: [api-conventions.md](api-conventions.md). UI details: [frontend-standards.md](frontend-standards.md).
