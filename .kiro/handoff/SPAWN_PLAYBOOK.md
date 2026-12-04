# Spawn playbook

How the `orchestrator` (or a human driving Kiro) delegates CONFLUX work to a specialist sub-agent and gets a usable result back.

## The Kiro mechanism (what is actually available)

- Custom agents are JSON files in [../agents/](../agents/) (`.kiro/agents/<name>.json`). The `name` field equals the file name stem.
- An agent can delegate only if its `tools` array contains `"subagent"`. The orchestrator also lists `"subagent/<name>"` entries to restrict which agents it may spawn. That restriction syntax is documented for Kiro CLI V3; whether the IDE enforces it is **not documented — TODO: confirm**. The orchestrator therefore also has a `permissions` rule `{ "capability": "subagent", "match": [ ...9 names... ], "effect": "allow" }`, which is the documented control.
- A sub-agent runs with **isolated context**: it does not see the parent's conversation, only the brief it is given plus its own `prompt` and `resources` (steering, the handoff template, and its `skill://` skills).
- The sub-agent returns its findings (its final response) to the parent. Sub-agents can run in parallel. With workflows enabled in the IDE, delegations appear under **Workflows**.
- Permissions: in the IDE every tool call a sub-agent makes is checked against **both** the parent's policy and the sub-agent's own `permissions`. `deny` wins; a call with no matching rule prompts the user. So a sub-agent can never do more than its parent allows, and read-only agents stay read-only even when spawned by the orchestrator.
- How a human asks for delegation in chat (exact phrasing, or a UI picker) is **TODO: confirm**; asking the orchestrator in plain language ("delegate the review to code-reviewer") is the expected pattern.

## The 10 steps

1. **Understand the request.** Restate the objective and acceptance criteria. Read `CLAUDE.md`, `agents.md`, the relevant `docs/*.md`, and any spec in `.kiro/specs/<feature>/`.
2. **Map the layers.** Trace UI → state → IPC (`packages/ipc`) → Tauri core (`apps/desktop/src-tauri/src`) → API (`apps/api/src`) → DB (`packages/db`) → events → audit → tests → docs. Note which layers are actually affected.
3. **Split into tasks with single owners.** Use the ownership table in [AGENT_ROUTING.md](AGENT_ROUTING.md). One writer per file at a time.
4. **Order the tasks.** Contract first, then implementation, then tests, then review, then docs. Mark which tasks are parallel-safe.
5. **Write the brief.** Include: objective; acceptance criteria; in-scope paths; explicit out-of-scope; relevant docs, steering and skills; prior handoffs (pasted, since the sub-agent cannot see them otherwise); verification commands; and "end with a filled `.kiro/handoff/HANDOFF_TEMPLATE.md`".
6. **Spawn.** Delegate to the named agent (only the nine allowed names). Run parallel-safe read-only tasks together; keep writers sequential.
7. **Wait for the result; do not duplicate the work.** Do not do the delegated task yourself in the meantime, and never invent or predict a sub-agent's result.
8. **Check the handoff.** Apply [CHECKLIST_AFTER_HANDOFF.md](CHECKLIST_AFTER_HANDOFF.md): all 16 sections, files within scope, test claims quoted, risks listed. Spot-check key claims against the repository.
9. **Route onward or send back.** Missing pieces go back to the same agent with a specific list. Security-relevant changes go to `security-auditor`; every code change goes to `code-reviewer`; contract changes go to `docs-writer`.
10. **Integrate and report.** Produce the `CLAUDE.md` section 11 report (Implemented / Files / Tests / Security / Known limitations / Next dependency) plus a final handoff. Leave commits, pushes and releases to the user.

## Brief skeleton

```text
Agent: <name>
Objective: <one sentence>
Acceptance criteria:
- [ ] ...
In scope: <repo-relative paths>
Out of scope: <paths / concerns>
Read first: CLAUDE.md, agents.md, <docs>, <steering>
Previous handoff: <paste or "none">
Verify with: <narrowest commands, or "report only">
Return: a filled .kiro/handoff/HANDOFF_TEMPLATE.md (all 16 sections)
```

## Limitations

- Sub-agents cannot see the parent conversation; anything omitted from the brief is unknown to them.
- A sub-agent cannot spawn agents unless its own definition has the `subagent` tool; none of the nine specialists do, so delegation is one level deep by design.
- `SubagentStop` hooks are documented for CLI V3 only; do not rely on them in the IDE.
- Agents without the `shell` tool (`ui-implementer`, `backend-engineer`, `docs-writer`, `refactor-specialist`, read-only agents) cannot run tests; their handoffs list commands as `not run` for `test-engineer`.
- Shell commands always prompt (no `allow` rules exist for shell in this configuration).
