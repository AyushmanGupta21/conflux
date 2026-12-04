CREATE TABLE issue_connections (
        connection_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        name TEXT NOT NULL,
        auth_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'connected',
        base_url TEXT NOT NULL,
        email_or_username TEXT,
        scopes TEXT NOT NULL DEFAULT '[]',
        secret_key_ref TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE conflux_tasks (
        task_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo',
        priority TEXT NOT NULL DEFAULT 'medium',
        assignee TEXT,
        labels TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE external_issue_links (
        link_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES conflux_tasks(task_id),
        connection_id TEXT NOT NULL REFERENCES issue_connections(connection_id),
        external_issue_id TEXT NOT NULL,
        external_issue_key TEXT NOT NULL,
        external_issue_url TEXT NOT NULL,
        sync_direction TEXT NOT NULL DEFAULT 'bidirectional',
        last_synced_at INTEGER,
        sync_status TEXT NOT NULL DEFAULT 'synced',
        conflict_data TEXT
      );

      CREATE INDEX idx_issue_conn_provider ON issue_connections(provider);
      CREATE INDEX idx_issue_conn_status ON issue_connections(status);
      CREATE INDEX idx_conflux_tasks_workspace ON conflux_tasks(workspace_id);
      CREATE INDEX idx_conflux_tasks_status ON conflux_tasks(status);
      CREATE INDEX idx_external_issue_links_task ON external_issue_links(task_id);
      CREATE INDEX idx_external_issue_links_conn ON external_issue_links(connection_id);
      CREATE INDEX idx_external_issue_links_key ON external_issue_links(external_issue_key);
