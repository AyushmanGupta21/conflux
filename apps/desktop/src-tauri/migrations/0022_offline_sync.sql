CREATE TABLE IF NOT EXISTS offline_mutations (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        entity_type TEXT NOT NULL,
        action TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        client_timestamp INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_attempt_at INTEGER,
        error TEXT,
        conflict_details_json TEXT
      );

      CREATE TABLE IF NOT EXISTS offline_policy_cache (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        policy_snapshot_json TEXT NOT NULL,
        cached_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        downgraded_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_offline_mutations_workspace ON offline_mutations(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_offline_mutations_status ON offline_mutations(status);
      CREATE INDEX IF NOT EXISTS idx_offline_mutations_timestamp ON offline_mutations(client_timestamp);
      CREATE INDEX IF NOT EXISTS idx_offline_policy_cache_workspace ON offline_policy_cache(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_offline_policy_cache_expires ON offline_policy_cache(expires_at);
