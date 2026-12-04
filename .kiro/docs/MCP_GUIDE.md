# MCP guide

MCP (Model Context Protocol) servers give Kiro extra tools. This workspace ships with **no** MCP servers: [../settings/mcp.json](../settings/mcp.json) is `{"mcpServers": {}}`.

## Where configuration lives

| Level | File | Notes |
| --- | --- | --- |
| Workspace | `.kiro/settings/mcp.json` | Shared via the repo; keep secrets out |
| User | `~/.kiro/settings/mcp.json` | Personal servers and credentials references |
| Agent | `mcpServers` in `.kiro/agents/<name>.json` | Highest priority for that agent |

User and workspace configs are merged; the workspace wins on conflicts. Saving the file reconnects servers. None of the CONFLUX agents define `mcpServers` or `includeMcpJson` today ([AGENTS_GUIDE.md](AGENTS_GUIDE.md)).

## Server fields

Local (stdio) server: `command`, `args`, `env`, `disabled`, `autoApprove`, `disabledTools`.
Remote server: `url`, `headers`, `env`, `oauth`, `oauthScopes`.

Illustrative shape only — not a recommended server:

```json
{
  "mcpServers": {
    "example-local": {
      "command": "example-mcp-binary",
      "args": ["--flag"],
      "env": { "EXAMPLE_TOKEN": "${EXAMPLE_TOKEN}" },
      "disabled": true,
      "autoApprove": [],
      "disabledTools": []
    }
  }
}
```

## Secrets

- Never put a token, key or password literally in `mcp.json`. Reference environment variables as `${VAR}` in `env` or `headers`.
- Referenced variables must be approved in Kiro settings ("Mcp Approved Env Vars") before they are passed.
- Prefer putting servers that need credentials in the user-level file, not the workspace file.

## Security rules for CONFLUX

- Treat MCP tool output as untrusted data, like model output (root `CLAUDE.md`).
- Keep `autoApprove` empty unless a tool is strictly read-only and you have reviewed it.
- Adding an MCP capability to an agent is a permissions change: review it with `security-auditor` and update [AGENTS_GUIDE.md](AGENTS_GUIDE.md).
- Agent permission rules can govern MCP calls with the `mcp` capability (pattern syntax for MCP tool names: `TODO: confirm`).

Problems: [TROUBLESHOOTING.md](TROUBLESHOOTING.md#mcp-failures).
