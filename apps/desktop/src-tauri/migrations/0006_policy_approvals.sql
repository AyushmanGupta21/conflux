CREATE TABLE approvals (
        approval_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        run_id TEXT NOT NULL REFERENCES agent_runs(run_id),
        agent_id TEXT NOT NULL REFERENCES agents(agent_id),
        tool_name TEXT NOT NULL,
        parameters_hash TEXT NOT NULL,
        parameters_json TEXT NOT NULL DEFAULT '{}',
        risk_class TEXT NOT NULL,
        decision_state TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        requested_at INTEGER NOT NULL,
        decided_at INTEGER,
        decided_by TEXT,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE persistent_permissions (
        permission_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        agent_id TEXT NOT NULL REFERENCES agents(agent_id),
        tool_name TEXT NOT NULL,
        resource_pattern TEXT NOT NULL,
        granted_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX idx_approvals_workspace_id ON approvals(workspace_id);
      CREATE INDEX idx_approvals_run_id ON approvals(run_id);
      CREATE INDEX idx_approvals_status ON approvals(status);
      CREATE INDEX idx_persistent_permissions_workspace ON persistent_permissions(workspace_id, agent_id);
