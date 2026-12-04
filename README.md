# CONFLUX

**The multiplayer engineering workspace.** A desktop code editor where people and their AI agents work on the same project together, live, across devices: shared tasks, file ownership, agents' edits shown as they happen, and changes that travel between teammates' machines.

## Download

Get the latest Windows installer from **[Releases](https://github.com/AyushmanGupta21/conflux/releases/latest)**: `CONFLUX_<version>_x64-setup.exe`.

- Windows 10 or 11, 64-bit.
- The installer is not code-signed yet, so Windows may show "Windows protected your PC". Click **More info → Run anyway**.
- Each release lists the installer's SHA-256 checksum, so you can check your download.

## Updates

Once installed, CONFLUX checks this page for new versions. When one is available, the status bar offers to download it, then shows **Restart to update**. Every update is signed, and the app installs only updates whose signature matches the key built into it.

## Getting started

1. Install and open CONFLUX.
2. Sign in (you need an account from your team's CONFLUX server).
3. Open a folder, and create or link a shared project.
4. Add a model key in **Manage models…** (free options: Groq, NVIDIA NIM), then give an agent a task.

## Source code

| Folder | What it is |
|---|---|
| [`apps/desktop`](apps/desktop) | The desktop app: Tauri v2 Rust core (`src-tauri`) and React + TypeScript interface (`src/renderer`). |
| [`apps/api`](apps/api) | The team server: Fastify API, realtime WebSocket gateway, collaborative documents. |
| [`packages`](packages) | Shared code: typed IPC contract, database schema and migrations, permissions, SDKs. |
| [`infra`](infra) | Docker Compose for local development (PostgreSQL, Redis, NATS, Keycloak) and production. |
| [`docs`](docs) | Architecture, API, security, collaboration and agent-system documentation. |
| [`.kiro`](.kiro) | Kiro workspace configuration: steering, custom agents, skills, hooks and spec templates. |

### Build and run

Requirements: Node.js 22, pnpm 9, Rust (stable), Docker.

```bash
pnpm install
pnpm infra:up        # PostgreSQL, Redis, NATS, Keycloak
pnpm db:migrate
pnpm dev:api         # team server
pnpm dev:desktop     # desktop app
```

Checks: `pnpm typecheck`, `pnpm test`, `pnpm test:integration`, `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`.

See [docs/guides/01-developer-setup.md](docs/guides/01-developer-setup.md) for details.
