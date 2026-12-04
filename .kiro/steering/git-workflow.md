---
inclusion: manual
---

# CONFLUX — Git Workflow

Reference with `#git-workflow` when committing, branching, preparing a PR or a release. Base rules: [CLAUDE.md §9](../../CLAUDE.md) (Git discipline). Step-by-step skill: [../skills/git-commit-and-pr/SKILL.md](../skills/git-commit-and-pr/SKILL.md).

## When to commit or push

- Commit, push, tag or open a PR **only when the user asks**.
- The source is not on a shared remote yet; pushing it anywhere needs the owner's explicit decision and a full-history secret scan first (docs/project-status.md §7, item 9). Treat any push as a decision for the owner.

## Commit messages

Conventional Commits, per `commitlint.config.cjs` (extends `@commitlint/config-conventional`):

- Allowed types: `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`, `test`.
- `subject-case` is disabled; the history uses lower-case, sentence-like subjects describing the user-visible outcome.
- Scopes are optional and name the area, as in recent history: `feat(projects): …`, `fix(ui): …`, `test(e2e): …`, `chore: …`.
- Body: why the change was needed and anything a reviewer must know (security, migration, limitation).
- Do not add AI-assistant `Co-Authored-By` trailers unless the owner asks for them.

commitlint is not a declared dependency and no hook runs it, so the format is a convention, not enforced. Enforcement: TODO: confirm.

Illustrative (not from history): `fix(team): keep a conflicting changeset aside instead of overwriting the open file`.

## Branches

Observed: `main` (default) and feature branches named `feat/<name>`. No branching strategy, review rule or merge method is documented. TODO: confirm.

- Do not commit directly to `main` for feature work; branch first.
- Never force-push or rewrite shared history without explicit instruction.

## Focused changes

- One logical change per commit; do not mix refactors, formatting and features.
- Do not touch unrelated files, reformat untouched code, or change lockfiles (`pnpm-lock.yaml`, `apps/desktop/src-tauri/Cargo.lock`) unless the change is a dependency change.
- Contract changes (IPC schema, API, migration) ship with every consumer in the same change.

## Never commit

- `.env` / `.env.*` (only `.env.example` and `infra/production/env.example` are tracked), private keys, updater signing keys, API keys, tokens, OIDC client secrets, local DBs, test screenshots containing secrets.
- Build and test output (`dist/`, `release/`, `apps/desktop/src-tauri/target/`, `test-results/`, `playwright-report/`, `coverage/`) — already in `.gitignore`; do not force-add.

Run `pnpm scan:secrets` before committing anything that touches config, fixtures, logs or docs with examples.

## Before destructive operations

`reset --hard`, `clean`, `checkout -- .`, branch deletion, `rebase`, history rewrites, deleting files you did not create: inspect first (`git status`, `git diff`, `git log`, `git stash list`), state what will be lost, and get confirmation. Never delete unknown files.

## Pre-commit checks (minimum)

`pnpm typecheck` · the narrowest relevant tests · parity check for IPC changes · `pnpm scan:secrets`. Full matrix: [testing-standards.md](testing-standards.md).

## Releases

- Desktop releases are cut per [docs/guides/09-release-guide.md](../../docs/guides/09-release-guide.md): bump `apps/desktop/package.json` `version`, commit, tag `v<version>`, push the tag; `release.yml` builds, signs, smoke-tests and creates a **draft** GitHub Release that a human reviews and publishes.
- Do not build-and-publish a release from a local machine unless the documented deployment process for that release explicitly requires it.
- Release notes: [../prompts/release-notes.md](../prompts/release-notes.md) — only verified changes from `git log`/`git diff`.
