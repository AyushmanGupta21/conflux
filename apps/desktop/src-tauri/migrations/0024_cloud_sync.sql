CREATE TABLE IF NOT EXISTS cloud_projects (
        project_id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        name TEXT NOT NULL,
        slug TEXT,
        description TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        your_role TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        linked_workspace_id TEXT REFERENCES project_workspaces(workspace_id) ON DELETE SET NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cloud_tasks (
        task_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES cloud_projects(project_id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT,
        status TEXT NOT NULL,
        priority TEXT NOT NULL,
        assignee_type TEXT,
        assignee_id TEXT,
        blocked_reason TEXT,
        version INTEGER NOT NULL DEFAULT 0,
        created_by_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        -- 'server' = confirmed by the server; 'local' = optimistic, awaiting acknowledgement
        origin TEXT NOT NULL DEFAULT 'server' CHECK (origin IN ('server', 'local'))
      );
      CREATE INDEX IF NOT EXISTS idx_cloud_tasks_project ON cloud_tasks(project_id, status);

      CREATE TABLE IF NOT EXISTS sync_state (
        project_id TEXT PRIMARY KEY REFERENCES cloud_projects(project_id) ON DELETE CASCADE,
        connection_state TEXT NOT NULL DEFAULT 'idle',
        last_server_sequence INTEGER NOT NULL DEFAULT 0,
        last_successful_sync_at INTEGER,
        snapshot_sequence INTEGER,
        last_error TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_inbox (
        event_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        applied_at INTEGER NOT NULL,
        UNIQUE (project_id, sequence)
      );

      CREATE TABLE IF NOT EXISTS sync_outbox (
        operation_id TEXT PRIMARY KEY,
        local_seq INTEGER NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        command_type TEXT NOT NULL,
        aggregate_type TEXT,
        aggregate_id TEXT,
        payload_json TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL DEFAULT 'pending'
          CHECK (state IN ('pending', 'sending', 'acknowledged', 'rejected', 'conflict', 'dead_letter')),
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER,
        last_error TEXT,
        server_sequence INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sync_outbox_due ON sync_outbox(state, next_attempt_at);
      CREATE INDEX IF NOT EXISTS idx_sync_outbox_project ON sync_outbox(project_id, local_seq);
