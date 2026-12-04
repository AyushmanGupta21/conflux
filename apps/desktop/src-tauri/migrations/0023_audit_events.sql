CREATE TABLE IF NOT EXISTS audit_events (
        event_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        category TEXT NOT NULL,
        action TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_name TEXT,
        status TEXT NOT NULL,
        resource_id TEXT,
        resource_type TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        hash TEXT NOT NULL,
        prev_hash TEXT,
        timestamp INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_events_workspace_time ON audit_events(workspace_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_audit_events_category_time ON audit_events(category, timestamp);
      CREATE INDEX IF NOT EXISTS idx_audit_events_action ON audit_events(action);
      CREATE INDEX IF NOT EXISTS idx_audit_events_actor ON audit_events(actor_type, actor_id);
