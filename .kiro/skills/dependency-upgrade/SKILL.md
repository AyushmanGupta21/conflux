---
name: dependency-upgrade
description: Add, upgrade or remove dependencies in CONFLUX safely - pnpm 9 workspace packages with pnpm-lock.yaml discipline (frozen lockfile in CI, never accidental lockfile churn), Rust crates in apps/desktop/src-tauri/Cargo.toml with Cargo.lock, and the supply-chain scripts (pnpm audit:deps, scan:licenses, review:native, generate:sbom). Use when bumping a library or toolchain, responding to a vulnerability advisory, or justifying a new dependency.
---

# Dependency upgrade

## Purpose

Change the dependency graph deliberately, one concern at a time, with a reviewable lockfile diff, passing scans and tests. CONFLUX policy ([agents.md](../../../agents.md), [CLAUDE.md](../../../CLAUDE.md)): do not add dependencies without a concrete reason, and never change lockfiles accidentally.

## When to use

- A vulnerability advisory (`pnpm audit`) or a CI `security` job failure.
- A planned upgrade (e.g. Fastify, Vite, Tauri plugins, tokio).
- A feature genuinely needs a new library that no existing dependency covers.

Not for: incidental lockfile changes produced while doing other work - revert those.

## Inputs needed

- Package(s), current and target version, reason (advisory id, feature, EOL).
- Which workspace(s) use it: `apps/desktop`, `apps/api`, `packages/{agent-sdk,config,db,ipc,permissions,tool-sdk,tsconfig}`, or the Rust core.
- Changelog/breaking changes for the target version.

## Step-by-step procedure

1. **Justify** a new dependency: check whether an existing one already covers it ([tech steering](../../steering/tech.md)); check its license is permitted (MIT, Apache-2.0, BSD-2/3, ISC, 0BSD, CC0-1.0, Unlicense, Python-2.0 per `scripts/scan-licenses.mjs`; GPL/AGPL/LGPL/SSPL are forbidden).
2. **Branch** for the upgrade alone ([git-commit-and-pr](../git-commit-and-pr/SKILL.md)).
3. **JavaScript/TypeScript (pnpm)**:
   - Use the pinned toolchain: `packageManager: pnpm@9.15.9`, Node `>=22` (`.nvmrc` pins the CI version); `.npmrc` sets `engine-strict=true` and `prefer-frozen-lockfile=true`.
   - Change one workspace explicitly: `pnpm --filter @conflux/<pkg> add <dep>@<range>` (or `add -D`). Do not hand-edit `pnpm-lock.yaml`.
   - Runtime vs dev: anything imported at runtime by the API or packaged into the renderer is a `dependency`.
   - Inspect the lockfile diff: it should touch only the intended package and its transitive tree. Unexpected wide churn means the wrong pnpm version or an unintended re-resolve - stop and investigate.
4. **Rust (Cargo)**:
   - Edit `apps/desktop/src-tauri/Cargo.toml`, then update only that crate: `cargo update -p <crate> --manifest-path apps/desktop/src-tauri/Cargo.toml`.
   - Review the `Cargo.lock` diff the same way. Tauri core, `@tauri-apps/*` JS packages and `tauri-plugin-*` crates should move together (TODO: confirm the project's version-alignment rule).
5. **Run the supply-chain scripts** from the repo root:
   - `pnpm audit:deps` (`pnpm audit --json`; fails on any high or critical).
   - `pnpm scan:licenses`.
   - `pnpm review:native` (no native Node addons ship today; add an entry if one is introduced).
   - `pnpm generate:sbom` writes root `sbom.json` (tracked). Regenerate only when dependencies of the scanned workspaces change, and commit it with the upgrade.
6. **Verify**: `pnpm typecheck`, affected `pnpm --filter <pkg> test`, `pnpm test:integration` for API/DB deps (infra up), `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` and `pnpm --filter @conflux/desktop build:renderer` for desktop deps, and E2E for anything touching the renderer, IPC or Tauri.
7. **Commit** manifest + lockfile (+ SBOM) together: `build(deps): bump fastify to 5.x.y` style (illustrative).

## Project-specific conventions

- CI installs with `pnpm install --frozen-lockfile` in every job; a manifest change without the matching lockfile fails CI.
- CI `security` job runs `pnpm audit --prod --audit-level=high` (production deps only); `scripts/audit-dependencies.mjs` is stricter (all deps).
- `scripts/scan-licenses.mjs` checks only direct deps of the root, `apps/desktop`, `packages/ipc`, `packages/agent-sdk`, `packages/tool-sdk`, resolved from root `node_modules`; API/DB/config/permissions packages and Rust crates are not covered - check those licenses manually.
- `scripts/generate-sbom.mjs` covers the same npm workspaces and does not include Cargo crates.
- No Rust advisory scanner (cargo-audit/cargo-deny) is configured in the repo (TODO: confirm whether one is run elsewhere).
- Modules imported at runtime (for example `ws` in `apps/api`) must be real `dependencies`, not dev-only.
- JS-side Tauri packages are `@tauri-apps/api` and `@tauri-apps/cli` (`^2`) in `apps/desktop/package.json`.
- Never commit `.env` files or keys; never add a postinstall script from an untrusted package without review.

## Examples

Illustrative advisory fix:

```text
1. pnpm audit:deps -> high in transitive "foo" via @conflux/api > bar@1.2.0
2. pnpm --filter @conflux/api add bar@^1.2.5
3. lockfile diff: bar + foo only
4. pnpm audit:deps, pnpm scan:licenses, pnpm --filter @conflux/api test, pnpm test:integration
5. commit: "build(deps): bump bar to 1.2.5 (fixes high advisory in foo)"
```

## Checklist

- [ ] Reason documented; no existing dependency covers the need.
- [ ] License permitted; transitive tree reviewed.
- [ ] Only intended changes in `pnpm-lock.yaml` / `Cargo.lock`; correct pnpm version used.
- [ ] `audit:deps`, `scan:licenses`, `review:native` pass; `sbom.json` regenerated when relevant.
- [ ] Typecheck and affected tests (unit, integration, Rust, E2E) run and reported.
- [ ] Breaking changes handled; docs updated if commands/config changed.

## Common pitfalls

- Running `pnpm install` with a different pnpm major and committing a reformatted lockfile.
- `cargo update` without `-p`, upgrading the whole Rust graph.
- Bundling an upgrade with feature work, making regressions unattributable.
- Fixing an audit failure by lowering the audit level or ignoring the advisory.

## Handoff notes

In the [handoff](../../handoff/HANDOFF_TEMPLATE.md) list each dependency (from -> to), the lockfile scope, scan outputs and tests run. Send license or advisory questions to `security-auditor` ([security-review](../security-review/SKILL.md)).
