CREATE TABLE observability_connections (
        connection_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        provider TEXT NOT NULL,
        name TEXT NOT NULL,
        instance_url TEXT,
        organization TEXT,
        project TEXT,
        secret_key_ref TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'connected',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_synced_at INTEGER
      );

      CREATE TABLE observability_incidents (
        incident_id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL REFERENCES observability_connections(connection_id),
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        provider TEXT NOT NULL,
        external_id TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        severity TEXT NOT NULL DEFAULT 'medium',
        status TEXT NOT NULL DEFAULT 'triggered',
        service_name TEXT,
        environment TEXT,
        stack_trace TEXT,
        event_count INTEGER NOT NULL DEFAULT 1,
        first_seen_at INTEGER,
        last_seen_at INTEGER NOT NULL,
        external_url TEXT,
        tags_json TEXT NOT NULL DEFAULT '{}',
        imported_task_id TEXT REFERENCES conflux_tasks(task_id),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX idx_obs_conn_workspace_provider ON observability_connections(workspace_id, provider);
      CREATE INDEX idx_obs_incidents_workspace_status ON observability_incidents(workspace_id, status);
      CREATE INDEX idx_obs_incidents_provider ON observability_incidents(provider);
      CREATE INDEX idx_obs_incidents_external_id ON observability_incidents(external_id);
