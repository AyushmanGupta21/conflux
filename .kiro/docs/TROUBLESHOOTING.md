# Troubleshooting

Common problems with the CONFLUX Kiro configuration and how to check them. Where Kiro's own behaviour is not documented, the item says `TODO: confirm`.

## Steering not loading

- Check the file is in [../steering/](../steering/) and ends in `.md`.
- Front matter must be the **first bytes**: `---` on line 1, no blank line, no BOM, closed by a second `---`.
- `inclusion` must be `always`, `fileMatch`, `manual` or `auto`.
  - `fileMatch` needs `fileMatchPattern` (string or array) that matches the files actually in context.
  - `manual` loads only when you type `#name` in chat.
  - `auto` needs both `name` and `description`; a vague description rarely matches.
- Custom agents get steering through `"file://.kiro/steering/**/*.md"` in `resources`; if you moved steering files, update that glob.

See [STEERING_GUIDE.md](STEERING_GUIDE.md).

## Bad front matter

Symptoms: steering always/never included, skill not found. Causes:
- Text or a blank line before the opening `---`.
- Tabs or invalid YAML (unquoted `:` in a description, unbalanced quotes).
- Glob patterns in `fileMatchPattern` not quoted.

## Skills not activating

- `name` in front matter differs from the folder name (`.kiro/skills/<name>/SKILL.md`).
- File is not named exactly `SKILL.md`.
- `description` is too vague for discovery — say *when* to use it with CONFLUX terms.
- For custom agents: the agent's `resources` lack the `skill://.kiro/skills/<name>/SKILL.md` entry. Agents load skills only via `skill://` resources.
- Manual use: type `/name`.

See [SKILLS_GUIDE.md](SKILLS_GUIDE.md).

## Custom agents not appearing

- Workspace not trusted (`TODO: confirm` the exact trust prompt/setting).
- Invalid JSON: comments, trailing commas, unescaped quotes or raw newlines inside the inline `prompt` (use `\n`). Validate with any JSON parser.
- `name` does not match the file stem.
- Legacy CLI 2.x fields present (`allowedTools`, `toolsSettings`, `toolAliases`, `keyboardShortcut`) — remove them.
- File not in `.kiro/agents/` or not ending in `.json`.

See [AGENTS_GUIDE.md](AGENTS_GUIDE.md).

## Sub-agent delegation errors

- Parent lacks `"subagent"` in `tools` — only [orchestrator](../agents/orchestrator.json) has it.
- Target not listed as `subagent/<name>` in the parent's `tools` (CLI V3 syntax; IDE enforcement `TODO: confirm`).
- Missing or mismatched `subagent` permission rule: names in `match` must equal the agents' `name` fields exactly.
- Unknown agent name (typo, or agent JSON failed to load — see above).
- A sub-agent tool call is denied: in the IDE both parent and sub-agent permissions apply and deny wins. Read-only agents (`frontend-architect`, `code-reviewer`, `security-auditor`) cannot write or run shell by design.
- Results missing context: sub-agents have isolated context; put everything they need in the brief ([../handoff/SPAWN_PLAYBOOK.md](../handoff/SPAWN_PLAYBOOK.md)).

## Unexpected permission prompts or denials

- No matching rule → Kiro prompts. That is expected for writes outside an agent's pre-approved paths and for every shell command.
- Priority is deny > ask > allow; a broad `ask` or `deny` overrides a narrower `allow`.
- `*` matches within one path segment, `**` across segments: `apps/*` does not match `apps/api/src/app.ts`; `apps/**` does.

## Hook errors

- Trigger identifier not one of the documented ones (`PostFileSave`, `PreToolUse`, `PostToolUse`, `PermissionRequest`, `Stop`, `SessionStart`, `PreCompact`, `PostCompact`, `SubagentStop` [CLI V3 only]).
- `PermissionRequest` used with an agent action — it supports command actions only.
- Regex escaping in JSON: `\.` must be written `\\.`; an unescaped `\.` makes the JSON invalid.
- Matcher anchored with `^` but Kiro passes absolute paths (`TODO: confirm`) — try removing `^`.
- `"enabled": false` — `pnpm-lint-on-save` and `pre-commit-advisory-review` are off by default on purpose.
- `"version": "v1"` missing, or old `.kiro.hook` format used.
- Command timeouts: `timeout` is in seconds (default 60) and only applies to command actions.

See [HOOKS_GUIDE.md](HOOKS_GUIDE.md).

## MCP failures

- Env var referenced as `${VAR}` but not approved in Kiro settings ("Mcp Approved Env Vars"), or not set in the environment Kiro was started from.
- `command` not on `PATH` for the Kiro process (common on Windows when a tool was installed after Kiro started — restart Kiro).
- Server marked `"disabled": true`, or a needed tool listed in `disabledTools`.
- JSON errors in `.kiro/settings/mcp.json`; saving the file reconnects servers.
- A user-level server overridden by a same-named workspace server (workspace wins).

See [MCP_GUIDE.md](MCP_GUIDE.md).

## Invalid resource paths

- `resources` paths are relative to the workspace root: `file://.kiro/steering/**/*.md`, not `file://../steering/...` and not an absolute path.
- `skill://` must point at the `SKILL.md` file of an existing skill folder.
- A glob that matches nothing fails silently (`TODO: confirm` whether Kiro warns); check the folder exists.

## Tests "pass" but nothing was checked

- `pnpm lint` currently runs no linters (no package lint scripts) — `TODO: confirm` before relying on it.
- `pnpm --filter @conflux/api test` and `pnpm --filter @conflux/db test` run unit tests only; integration tests need `test:integration`, `pnpm infra:up` and a migrated test DB.
- E2E needs a build (`pnpm --filter @conflux/desktop build:e2e`) and `CONFLUX_E2E_EXE`.
