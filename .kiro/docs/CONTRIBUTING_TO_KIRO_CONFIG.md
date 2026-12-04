# Contributing to the Kiro configuration

How to change anything under `.kiro/` safely.

## Principles

1. **Never invent.** Only use Kiro fields, triggers and capabilities documented by Kiro, and only CONFLUX commands, paths and APIs that exist in the repository. Write `TODO: confirm` otherwise.
2. **Least privilege.** New permissions start as prompts (no rule) or `ask`; add `allow` only for narrow, low-risk paths. Never give an agent `"*"` or `"@builtin"` tools. Never add shell `allow` rules.
3. **No secrets or personal data.** No credentials, personal names, emails, hostnames or absolute machine paths. Repo-relative paths only.
4. **Stay consistent with the root contracts.** `CLAUDE.md` and `agents.md` win; steering and agent prompts summarise them.
5. **Honest examples.** Anything illustrative is labelled as such; nothing claims to be output of a previous run.

## Checklist by area

### Steering ([STEERING_GUIDE.md](STEERING_GUIDE.md))
- [ ] Front matter is the first bytes; inclusion mode is valid (`always`, `fileMatch` + `fileMatchPattern`, `manual`, `auto` + `name` + `description`).
- [ ] No duplication of `docs/` content; link instead.

### Skills ([SKILLS_GUIDE.md](SKILLS_GUIDE.md))
- [ ] `name` equals the folder name; `description` says when to use it.
- [ ] Added as `skill://` resource to the agents that need it; tables in SKILLS_GUIDE updated.

### Agents ([AGENTS_GUIDE.md](AGENTS_GUIDE.md))
- [ ] Valid JSON (no comments, no trailing commas); `name` equals the file stem.
- [ ] Only documented fields; no legacy `allowedTools`, `toolsSettings`, `toolAliases`, `keyboardShortcut`.
- [ ] `resources` include steering and the handoff template.
- [ ] Permission rules reviewed for deny > ask > allow interactions (a broad `ask` cancels a narrower `allow`).
- [ ] New sub-agent added to orchestrator `tools` (`subagent/<name>`), its `subagent` permission rule, and [../handoff/AGENT_ROUTING.md](../handoff/AGENT_ROUTING.md).
- [ ] Permission changes reviewed with `security-auditor`.

### Hooks ([HOOKS_GUIDE.md](HOOKS_GUIDE.md))
- [ ] `"version": "v1"`; trigger is one of the documented identifiers.
- [ ] Regex backslashes doubled in JSON; matcher tested against a sample path.
- [ ] Command hooks run only real scripts; nothing destructive; no git commit/push.
- [ ] Noisy or unverified hooks ship with `"enabled": false` and a description saying why.

### Specs ([SPECS_WORKFLOW.md](SPECS_WORKFLOW.md))
- [ ] Use the templates in [../specs/_templates/](../specs/_templates/).

### MCP ([MCP_GUIDE.md](MCP_GUIDE.md))
- [ ] Secrets only via `${VAR}`; variables approved; `autoApprove` minimal.

### Handoff ([../handoff/README.md](../handoff/README.md))
- [ ] `HANDOFF_TEMPLATE.md` keeps exactly the 16 headings in order; agents' prompts reference it.

## Validating JSON

Any JSON validator works; for example (read-only, illustrative): `node -e "JSON.parse(require('fs').readFileSync('.kiro/agents/orchestrator.json','utf8'))"`.

## Committing

Follow [../steering/git-workflow.md](../steering/git-workflow.md) and the repository's Conventional Commits setup (`commitlint.config.cjs`). Keep `.kiro/` changes in focused commits, separate from product code. Agents do not commit; the user does.
