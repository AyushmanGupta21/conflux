CREATE TABLE communication_channels (
        channel_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        provider TEXT NOT NULL,
        name TEXT NOT NULL,
        destination_url TEXT NOT NULL,
        secret_key_ref TEXT NOT NULL,
        enabled_events_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active',
        last_notified_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE communication_dispatches (
        dispatch_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES communication_channels(channel_id),
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        event_type TEXT NOT NULL,
        title TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'delivered',
        http_status_code INTEGER,
        error TEXT,
        dispatched_at INTEGER NOT NULL
      );

      CREATE INDEX idx_comm_channels_workspace ON communication_channels(workspace_id);
      CREATE INDEX idx_comm_channels_provider ON communication_channels(provider);
      CREATE INDEX idx_comm_dispatches_channel ON communication_dispatches(channel_id);
      CREATE INDEX idx_comm_dispatches_workspace ON communication_dispatches(workspace_id);
      CREATE INDEX idx_comm_dispatches_event ON communication_dispatches(event_type);
