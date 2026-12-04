# Hooks guide

Hooks automate a prompt or command when an event happens. CONFLUX hooks are JSON files in [../hooks/](../hooks/) using the v1 format.

## Format

```json
{
  "version": "v1",
  "hooks": [
    {
      "name": "example",
      "description": "What it does and why",
      "trigger": "PostFileSave",
      "matcher": "^apps/api/.*\\.ts$",
      "action": { "type": "agent", "prompt": "..." },
      "enabled": true
    }
  ]
}
```

- `action` is either `{ "type": "command", "command": "..." }` or `{ "type": "agent", "prompt": "..." }`.
- `timeout` (seconds, default 60) applies to command actions only.
- For file events, `matcher` is a regular expression on the file path. In JSON, a regex backslash must be doubled: `\.` is written `\\.`.

## Triggers

Identifiers documented with JSON/prose: `PostFileSave`, `PreToolUse`, `PostToolUse`, `PermissionRequest` (command actions only), `Stop` (agent finished its turn), `SessionStart`, `PreCompact`, `PostCompact`, `SubagentStop` (CLI V3 only).

The Kiro docs also mention File Create, File Delete, Prompt Submit and Pre/Post Task Execution triggers but do not give their JSON identifiers, so this workspace does not use them (`TODO: confirm` before adding). The old `.kiro.hook` file format is not used.

## Hooks in this workspace

| File | Hook | Trigger | Action | Enabled |
| --- | --- | --- | --- | --- |
| [lint-on-save.json](../hooks/lint-on-save.json) | `review-ts-on-save` | PostFileSave `^(apps\|packages)/.*\.(ts\|tsx)$` | Agent reviews the saved file against coding standards; report only | yes |
| [lint-on-save.json](../hooks/lint-on-save.json) | `pnpm-lint-on-save` | same | Command `pnpm lint` | **no** — no package defines a lint script yet (`TODO: confirm`) |
| [test-on-change.json](../hooks/test-on-change.json) | `suggest-tests-on-change` | PostFileSave `.ts/.tsx/.rs` under `apps/` or `packages/` | Agent finds the related test and proposes the narrowest command; asks before running; never runs integration/E2E automatically | yes |
| [update-docs-on-change.json](../hooks/update-docs-on-change.json) | `assess-docs-on-contract-change` | PostFileSave on `apps/api/src/**/*Routes.ts`, `packages/ipc/src/channels.ts`/`events.ts`, `packages/db/src/schema.ts`, `packages/db/migrations/*.sql` | Agent proposes edits to `docs/api.md`, `docs/guides/03-ipc-guide.md`, `docs/database.md`; does not edit | yes |
| [pre-commit-review.json](../hooks/pre-commit-review.json) | `pre-commit-advisory-review` | Stop | Agent prints an advisory checklist (changes, tests run/not run, security, docs, conventional commit suggestion) | **no** |

## Why some hooks are off

- **`pnpm lint`**: root `package.json` defines `lint` as `turbo run lint`, but no package has a `lint` script and eslint is not a declared dependency, so the command would succeed while checking nothing. The agent-review hook stands in until a real linter exists. To enable: add lint scripts, confirm `pnpm lint` reports real errors, then set `"enabled": true`.
- **Pre-commit review**: `Stop` fires after every agent turn, which would be noisy. Enable it just before you intend to commit and disable it afterwards. It is **not** a native git pre-commit hook, it does not block commits, and it never runs `git commit` or `git push`.

## Safety rules for hooks

- Hooks never run `git commit`, `git push`, `git reset` or destructive commands.
- Agent-action prompts tell the agent to report, not edit, and not to claim tests passed.
- Prefer agent actions that *propose* commands over command actions that run heavy suites on every save.

## Open questions

- Whether `matcher` sees a repo-relative path (`apps/api/...`) or an absolute path: `TODO: confirm`. The `^`-anchored matchers in `lint-on-save.json` and `test-on-change.json` assume repo-relative paths; if Kiro passes absolute paths, drop the leading `^` (the docs hook already uses a `$`-anchored pattern without `^`).
- How the saved file path is exposed to an agent-action prompt: `TODO: confirm`. The prompts refer to "the file that was just saved".

See also: [TROUBLESHOOTING.md](TROUBLESHOOTING.md#hook-errors).
