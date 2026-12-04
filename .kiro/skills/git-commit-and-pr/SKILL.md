---
name: git-commit-and-pr
description: Prepare focused CONFLUX commits and pull requests - Conventional Commits per commitlint.config.cjs (types build, chore, ci, docs, feat, fix, perf, refactor, revert, style, test; scopes like projects, chat, api, ui, e2e, desktop, team), feature branches off main, staged-file hygiene (no secrets, no accidental lockfile churn, no unrelated files), and PR descriptions that report Implemented / Files / Tests / Security / Known limitations / Next dependency. Use when committing work, splitting a change into commits, or opening a PR.
---

# Git commit and PR

## Purpose

Produce a history that is easy to review, bisect and revert, and PRs that state truthfully what changed and what was verified. Follow [git workflow steering](../../steering/git-workflow.md) and section 9 of [CLAUDE.md](../../../CLAUDE.md).

## When to use

- Work is implemented and verified and needs committing.
- A large change should be split into reviewable commits.
- Opening or updating a PR against `main`.

Commit or push only when the user/owner asks for it.

## Inputs needed

- The working tree status and diff (`git status`, `git diff`, `git diff --staged`).
- The task/spec id and the verification results (commands + outcomes).

## Step-by-step procedure

1. **Branch**: never commit feature work directly on `main`. Use `feat/<topic>` (seen in this repo) or the matching type prefix (`fix/<topic>` etc. - TODO: confirm branch naming beyond `feat/`).
2. **Inspect** the diff. Remove debug code. Confirm no unrelated files, no `.env`, keys, tokens, `*.pfx`, `.claude/settings.local.json` or build output are included.
3. **Lockfiles**: `pnpm-lock.yaml` and `apps/desktop/src-tauri/Cargo.lock` change only when a manifest changed intentionally ([dependency-upgrade](../dependency-upgrade/SKILL.md)). Otherwise restore them before committing.
4. **Stage deliberately** by path (`git add <paths>`), not `git add -A`, then re-read `git diff --staged`.
5. **Write the message** (Conventional Commits, enforced by `commitlint.config.cjs` with `@commitlint/config-conventional`):
   - `type(scope): subject` - allowed types: `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`, `test`. `subject-case` is disabled; the repo uses plain-language, behaviour-describing subjects.
   - Most frequent scopes in history: `desktop`, `e2e`, `api`, `team`, `ui`, `model`, `agent`, `realtime`, `collab`, `security`, `editor`, `ops` (docs), plus `projects`, `chat`, `ipc`, `team-ui`.
   - Body (optional): why, notable decisions, follow-ups.
6. **One concern per commit**: feature, its tests and its docs may go together; refactors, dependency bumps and formatting go separately.
7. **Hooks**: `.husky/pre-commit` runs `pnpm run typecheck`; `.husky/commit-msg` runs `npx --no -- commitlint --edit`. Husky and commitlint are not declared dependencies and `core.hooksPath` may not be set, so hooks may not run locally (history even contains a non-conforming `wip(collab)` commit; enforcement TODO: confirm). Run `pnpm typecheck` yourself before committing. Never bypass hooks with `--no-verify` to hide a failure.
8. **PR**: target `main` (CI `ci.yml` and `lint-typecheck.yml` run on PRs to `main`/`master`). There is no PR template in `.github/`; use the structure below.

## Project-specific conventions

- Real subjects from history: `feat(projects): adding someone to a shared project is an invitation they accept`, `test(e2e): accept an invitation in the app, then chat live both ways`, `fix(ui): ...`, `chore: remove the outdated session handoff note`.
- Subjects describe user-visible behaviour, not files touched.
- The commit author is the human owner's account; do not add AI co-author trailers.
- Do not rewrite published history, force-push shared branches, or delete unknown files/branches without explicit instruction.
- Releases are tag-driven (`vX.Y.Z`) and must match `apps/desktop/package.json` version ([ci-cd-pipeline](../ci-cd-pipeline/SKILL.md)).

## Examples

Illustrative commit:

```text
feat(chat): members can delete their own team chat messages

Adds DELETE /projects/:projectId/chat/:messageId (chat.write, author only),
a chat.message_deleted event, and the renderer action. Non-authors get 404.
```

Illustrative PR body:

```markdown
## Implemented
Members can delete their own chat messages; teammates see it disappear live.
## Files
apps/api/src/chat/chatRoutes.ts, packages/ipc/src/channels.ts, ...
## Tests
pnpm --filter @conflux/api test (pass), pnpm test:integration (chat.int.test.ts pass),
cargo test (pass). E2E teamChatInvites not run: backend stack unavailable.
## Security
Author-only via requireProjectAccess + author check; body never logged.
## Known limitations
No undo.
## Next dependency
None.
```

## Checklist

- [ ] On a feature branch; diff contains only the intended change.
- [ ] No secrets, env files, keys, local settings or build artifacts staged.
- [ ] Lockfiles untouched unless the change is a dependency change.
- [ ] Message passes the commitlint type list; subject explains behaviour.
- [ ] Typecheck and relevant tests run; PR lists exactly what ran and what did not.
- [ ] PR describes security impact and known limitations.

## Common pitfalls

- `git add -A` sweeping in logs, temporary files or local config that `.gitignore` does not cover.
- Using a type outside the allowed list (e.g. `feature:`, `tests:`).
- Claiming CI-equivalent verification when Windows-only jobs were not run locally.
- Mixing an accidental lockfile re-resolve into a feature commit.

## Handoff notes

Before handing work to `code-reviewer`, include branch name, commit list and PR link (if any) in the [handoff](../../handoff/HANDOFF_TEMPLATE.md) under Work Completed and Files Modified.
