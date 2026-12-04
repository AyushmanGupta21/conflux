---
name: ci-cd-pipeline
description: Understand, run locally and safely change CONFLUX's GitHub Actions pipelines - ci.yml (quality, Windows desktop job with renderer tests, cargo test/build and IPC channel parity, backend job with Postgres/Keycloak/NATS, renderer build, Windows Playwright E2E, NSIS package smoke test, security scans), lint-typecheck.yml, and the tag-driven release.yml (signing, updater manifest, SBOM, checksums, provenance, draft release). Use when CI fails, when adding a job or step, or when preparing or debugging a desktop release.
---

# CI/CD pipeline

## Purpose

Keep CI a faithful, fast gate and the release pipeline fail-closed. Every change to workflows must preserve the security posture: no secrets in logs, minimal `permissions`, signing keys only in GitHub environment secrets, human publication of releases. See [git workflow](../../steering/git-workflow.md) and [docs/guides/09-release-guide.md](../../../docs/guides/09-release-guide.md).

## When to use

- A CI job is red and you need to reproduce it locally.
- Adding a test suite, package or tool that CI must run.
- Preparing a tag release or changing `release.yml`.

## Inputs needed

- Failing job name and log excerpt, or the intended pipeline change.
- `.github/workflows/ci.yml`, `lint-typecheck.yml`, `release.yml` (read them; do not rely on memory).

## Step-by-step procedure

1. **Locate the job** (`ci.yml`, triggers: push/PR to `main`/`master`, concurrency cancels superseded runs):
   | Job | Runner | Runs |
   |---|---|---|
   | `quality` | ubuntu | `pnpm install --frozen-lockfile`, `pnpm run lint`, `pnpm run typecheck` |
   | `desktop` | windows | desktop typecheck, `pnpm --filter @conflux/desktop test`, `build:renderer`, `cargo test` + `cargo build` (src-tauri), `node apps/desktop/scripts/check-channel-parity.mjs --strict` |
   | `backend` | ubuntu + services | postgres:16.6-alpine, `infra/compose/postgres/init.sql`, Keycloak 26.2.0 with the compose realm, NATS 2.10.24 `-js`; unit tests for config/db/permissions/api; `test:integration` for db/api |
   | `build` | ubuntu | `build:renderer` |
   | `e2e` | windows | `build:e2e`, `pnpm run test:e2e` (backend specs skip: `CONFLUX_E2E_BACKEND` unset) |
   | `package` | windows | `pnpm --filter @conflux/desktop build` (NSIS), `scripts/smoke-release.mjs --installer ...` |
   | `security` | ubuntu | `pnpm audit --prod --audit-level=high`, grep-based secret scan |
2. **Reproduce locally** with the same command (Windows for desktop/e2e/package). For backend: `pnpm infra:up`, `pnpm db:migrate`, then the job's test commands. Integration tests use `conflux_test` only.
3. **Fix the cause**, not the gate. Never delete a step, add `continue-on-error`, lower the audit level, or skip a security test to go green ([security steering](../../steering/security.md)).
4. **Changing workflows**:
   - Keep `pnpm install --frozen-lockfile`, `node-version-file: ".nvmrc"`, `pnpm/action-setup@v4`, `dtolnay/rust-toolchain@stable`, `Swatinem/rust-cache@v2` patterns.
   - New package with tests: ensure its `test`/`test:integration` scripts exist and the relevant job's `--filter` list includes it.
   - New service dependency: mirror `infra/compose/docker-compose.yml` versions exactly.
   - Keep job-level `permissions` minimal; secrets only via `secrets.*` / environment secrets, never echoed.
5. **Release** (`release.yml`, tag `vX.Y.Z`, `vX.Y.Z-beta.N`, `vX.Y.Z-nightly.YYYYMMDD`):
   - Tag must equal `apps/desktop/package.json` `version`.
   - Pipeline: install -> typecheck -> desktop unit tests -> `node scripts/scan-secrets.mjs` -> `build:renderer` -> `cargo test` -> import Authenticode cert (PFX from environment secrets) -> `apps/desktop/scripts/release-config.mjs` -> `pnpm tauri build --config ...` -> verify signature -> `smoke-release.mjs` -> SBOM + `updater-manifest.mjs` (`latest.json`, stable only) + `SHA256SUMS.txt` -> build provenance attestation -> **draft** GitHub release.
   - Stable and beta fail without signing cert, `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_UPDATER_PUBKEY` and an https `CONFLUX_API_URL`; nightly may be unsigned.
   - A human edits notes and publishes; kill switch = move the release back to draft/pre-release.
6. **Report** which jobs you reproduced locally and which you could not (e.g. Windows-only steps).

## Project-specific conventions

- `pnpm run lint` currently lints nothing: no workspace package defines a `lint` script, and ESLint/Prettier are not declared dependencies even though `.eslintrc.cjs` / `.prettierrc` exist (TODO: confirm intended lint setup). `lint-typecheck.yml` duplicates `quality`.
- Root `test:integration` uses `--concurrency=1` (shared test database).
- `ci.yml` runs unit tests only for `@conflux/desktop`, `@conflux/config`, `@conflux/db`, `@conflux/permissions` and `@conflux/api`; `@conflux/ipc`, `@conflux/agent-sdk` and `@conflux/tool-sdk` tests run only locally via `pnpm test` (Turborepo) unless a job is extended.
- Parity needs a built `conflux_desktop.exe` (`cargo build` or `build:e2e`) and runs it with `--list-channels`.
- Root scripts `generate:checksums` and `sign:artifacts` exist but `release.yml` computes checksums with `sha256sum` and signs via Tauri/Authenticode instead (TODO: confirm whether the scripts are still used).
- No CD for the API is defined in workflows; production API deployment follows `infra/production/` and `docs/ops/production-deployment.md` (TODO: confirm deployment trigger).
- Do not publish releases from a local machine unless the documented deployment process requires it.

## Examples

Illustrative: adding a package's tests to CI.

```yaml
- name: Unit tests
  run: pnpm --filter @conflux/config --filter @conflux/db --filter @conflux/permissions --filter @conflux/api --filter @conflux/ipc test
```

## Checklist

- [ ] Failure reproduced with the job's exact command, or limitation stated.
- [ ] No gate weakened; no secret printed; `permissions` unchanged or narrowed.
- [ ] Service versions match `infra/compose/docker-compose.yml`.
- [ ] Lockfile frozen install still works.
- [ ] Release changes keep fail-closed signing/updater checks and draft-only publication.

## Common pitfalls

- Assuming `pnpm lint` green means code was linted.
- Forgetting the Windows-only nature of `desktop`, `e2e`, `package` (WebView2, `.exe` paths).
- Tag/version mismatch aborting the release.
- Adding a `--filter` for a package whose test script is named differently (`vitest run unit.test` filters by filename).

## Handoff notes

Use [handoff-writing](../handoff-writing/SKILL.md). Record job names, run URLs if available, local reproduction results, and any secret/environment setup a repository admin must do (never the values) under Required Next Actions.
