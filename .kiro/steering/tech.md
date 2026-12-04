---
inclusion: always
---

# CONFLUX — Technology

Canonical sources: [docs/techstack.md](../../docs/techstack.md), [docs/architecture.md](../../docs/architecture.md), [docs/guides/01-developer-setup.md](../../docs/guides/01-developer-setup.md), [docs/guides/13-backend-and-auth.md](../../docs/guides/13-backend-and-auth.md). Read a package's `package.json` / `Cargo.toml` before assuming a version.

## Toolchain

pnpm 9.15.9 workspaces + Turborepo 2 · Node >= 22 (`.nvmrc` pins 22.14.0) · TypeScript ^5.7.3 (strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` — `packages/tsconfig/base.json`) · Rust edition 2024 · Docker Compose for local infra.

## Desktop — `apps/desktop` (`@conflux/desktop`)

- **Shell / core:** Tauri v2, Rust crate in `apps/desktop/src-tauri` — tokio, rusqlite (bundled SQLite, migrations in `src-tauri/migrations`), reqwest + rustls, tokio-tungstenite, yrs 0.28, portable-pty, log + env_logger, thiserror/anyhow, `windows` crate. Plugins: deep-link, dialog, notification, opener, single-instance, updater.
- **Renderer:** React ^18.3.1, Vite ^5.4, Tailwind CSS ^4.3 (`@tailwindcss/vite`), Radix UI primitives wrapped shadcn-style in `components/ui` (class-variance-authority, tailwind-merge, clsx), lucide-react, Motion ^14, zustand ^5, Monaco ^0.52, xterm.js 5, @tanstack/react-virtual, react-resizable-panels, Yjs, sonner.
- **No URL router and no form library** — see [frontend-standards.md](frontend-standards.md).

## Backend — `apps/api` (`@conflux/api`)

Fastify ^5.6 run with `tsx`, `fastify-type-provider-zod`, zod ^3.24, @fastify/cors, @fastify/rate-limit, drizzle-orm ^0.45, ioredis, nats, jose, openid-client, ws, yjs, ulid. Routes under `/api/v1`. Conventions: [api-conventions.md](api-conventions.md).

## Data

- **Server:** PostgreSQL 16 with Row-Level Security; Drizzle schema in `packages/db/src/schema.ts`; raw SQL migrations `packages/db/migrations/NNNN_name.sql`; DB roles owner / app / worker.
- **Desktop:** local SQLite via rusqlite (workspaces, agent runs, audit, offline queue, etc.).
- **Redis:** session revocation store and shared rate-limit state.
- **NATS JetStream:** domain-event fan-out from the outbox to the realtime gateway.

## Architecture

Local (desktop) — the renderer is untrusted:

```text
React renderer (apps/desktop/src/renderer/src)
  → bridge/confluxApi.ts   (window.conflux.*; the Tauri-era replacement for "Preload")
  → Tauri invoke of the single `ipc` command (bridge/transport.ts)
  → Rust registry: main-window check → channel lookup → strict deserialize → desktop policy (ipc/policy.rs)
  → domain handler (src-tauri/src/domains/*) + services/ (audit, http, process, redact, secrets, ssrf, tasks)
  → filesystem (fs/pathsafe.rs) / processes / Git / SQLite / remote API
```

`agents.md` and older guides still say "Electron" and "Preload"; the code is Tauri v2. Electron is removed.

Remote (shared):

```text
API (Fastify) ↔ Realtime (WebSocket gateway, NATS) ↔ Project state (Postgres + RLS)
  ↔ Agent runtime (on each desktop) ↔ Context ↔ Verification
```

Writes append domain events to an outbox (`queueEvent`/`appendEvent`) → NATS → `src/realtime/realtimeServer.ts` → desktops, which re-fetch with their own access.

## Communication

- Renderer ↔ Rust: typed IPC channels (`packages/ipc`, zod) returning `IpcResult<T>`; push events from `packages/ipc/src/events.ts`.
- Desktop ↔ API: HTTPS JSON envelope `{ data, request_id, trace_id, next_cursor?, meta? }`; WebSocket for realtime and Yjs collab.
- Desktop → model providers: through the Rust model gateway (`domains/model`), never from the renderer. See [docs/guides/12-model-gateway.md](../../docs/guides/12-model-gateway.md).

## Auth

OIDC via `openid-client` — Keycloak locally (`infra/compose/keycloak` realm import), WorkOS planned for production ([docs/ops/workos-switch.md](../../docs/ops/workos-switch.md)). Sessions/JWT via `jose`. Role permissions from `@conflux/permissions` (`canInProject`, `canInOrg`). Desktop stores tokens/secrets with Windows DPAPI (`services/secrets.rs`).

## State management

zustand stores (`<feature>Store.ts`) hold renderer state; pure logic lives in `<feature>Model.ts`. Server is the source of truth for shared state; IPC events are wake signals followed by a fetch. Yjs/yrs for collaborative documents.

## Commands (root `package.json`)

| Purpose | Command |
|---|---|
| Local infra (Postgres, Redis, NATS, Keycloak) | `pnpm infra:up` / `pnpm infra:down` |
| Migrate server DB | `pnpm db:migrate` |
| Run API / desktop in dev | `pnpm dev:api` / `pnpm dev:desktop` |
| Typecheck all | `pnpm typecheck` |
| Unit / integration (needs infra) | `pnpm test` / `pnpm test:integration` |
| Rust tests | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` |
| E2E (build first) | `pnpm --filter @conflux/desktop build:e2e` then `pnpm test:e2e` |
| IPC parity | `node apps/desktop/scripts/check-channel-parity.mjs --strict` |
| Security / supply chain | `pnpm scan:secrets`, `pnpm audit:deps`, `pnpm scan:licenses`, `pnpm generate:sbom`, `pnpm review:native` |
| Lint | `pnpm lint` — currently a no-op (no package defines `lint`). TODO: confirm |

Testing details: [testing-standards.md](testing-standards.md).

## Deployment

- Desktop: `.github/workflows/release.yml` (Windows, Tauri NSIS, signing, smoke test, **draft** release). See [docs/guides/09-release-guide.md](../../docs/guides/09-release-guide.md).
- Server: `infra/production` (api.Dockerfile, Caddyfile, docker-compose.prod.yml, nats.conf, env.example). See [docs/ops/production-deployment.md](../../docs/ops/production-deployment.md) and [docs/ops/env-reference.md](../../docs/ops/env-reference.md).

## Constraints and dependency conventions

- Windows is the only shipped desktop platform.
- Do not add a dependency without a concrete reason; prefer existing libraries above (agents.md §3). New native/Rust deps go through `pnpm review:native`.
- Internal packages use `workspace:*` and are consumed as TypeScript source (no build step).
- Do not change lockfiles (`pnpm-lock.yaml`, `Cargo.lock`) accidentally.
- No Node.js APIs in the renderer; no filesystem/shell/HTTP Tauri plugins exposed to it (`src-tauri/capabilities/default.json`).
