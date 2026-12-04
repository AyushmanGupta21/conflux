CREATE TABLE mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        transport TEXT NOT NULL DEFAULT 'stdio',
        command TEXT NOT NULL,
        args_json TEXT NOT NULL DEFAULT '[]',
        env_json TEXT NOT NULL DEFAULT '{}',
        url TEXT,
        allowed_capabilities_json TEXT NOT NULL DEFAULT '[]',
        disabled_tools_json TEXT NOT NULL DEFAULT '[]',
        auto_start INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'disconnected',
        health_status TEXT NOT NULL DEFAULT 'healthy',
        last_ping_at INTEGER,
        latency_ms INTEGER,
        restart_count INTEGER NOT NULL DEFAULT 0,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        manifest_json TEXT,
        scopes_json TEXT NOT NULL DEFAULT '{}',
        error_message TEXT,
        workspace_id TEXT REFERENCES project_workspaces(workspace_id),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE mcp_audit_logs (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        server_id TEXT NOT NULL,
        server_name TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        action TEXT NOT NULL,
        caller_id TEXT,
        parameters_json TEXT,
        allowed INTEGER NOT NULL DEFAULT 1,
        decision_state TEXT NOT NULL DEFAULT 'ALLOW',
        reason TEXT,
        execution_duration_ms INTEGER,
        output_summary TEXT,
        error_message TEXT
      );

      CREATE INDEX idx_mcp_servers_workspace ON mcp_servers(workspace_id);
      CREATE INDEX idx_mcp_servers_status ON mcp_servers(status);
      CREATE INDEX idx_mcp_servers_health ON mcp_servers(health_status);
      CREATE INDEX idx_mcp_audit_logs_server ON mcp_audit_logs(server_id);
      CREATE INDEX idx_mcp_audit_logs_tool ON mcp_audit_logs(tool_name);
      CREATE INDEX idx_mcp_audit_logs_timestamp ON mcp_audit_logs(timestamp);
      CREATE INDEX idx_mcp_audit_logs_action ON mcp_audit_logs(action);
