CREATE TABLE deployment_connections (
        connection_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        provider TEXT NOT NULL,
        name TEXT NOT NULL,
        project_id_or_site_id TEXT NOT NULL,
        secret_key_ref TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'connected',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE deployment_records (
        deployment_id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL REFERENCES deployment_connections(connection_id),
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        provider TEXT NOT NULL,
        name TEXT NOT NULL,
        environment TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        commit_sha TEXT,
        branch TEXT,
        preview_url TEXT,
        production_url TEXT,
        approval_status TEXT NOT NULL DEFAULT 'not_required',
        approved_by TEXT,
        approved_at INTEGER,
        external_id TEXT,
        rollback_of_deployment_id TEXT,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE deployment_audits (
        audit_id TEXT PRIMARY KEY,
        deployment_id TEXT NOT NULL REFERENCES deployment_records(deployment_id),
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        timestamp INTEGER NOT NULL
      );

      CREATE INDEX idx_deployment_conn_workspace ON deployment_connections(workspace_id);
      CREATE INDEX idx_deployment_conn_provider ON deployment_connections(provider);
      CREATE INDEX idx_deployment_records_workspace ON deployment_records(workspace_id);
      CREATE INDEX idx_deployment_records_env ON deployment_records(environment);
      CREATE INDEX idx_deployment_records_status ON deployment_records(status);
      CREATE INDEX idx_deployment_audits_deployment ON deployment_audits(deployment_id);
      CREATE INDEX idx_deployment_audits_workspace ON deployment_audits(workspace_id);
