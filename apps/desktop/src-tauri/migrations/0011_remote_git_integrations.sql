CREATE TABLE git_remote_connections (
        connection_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        name TEXT NOT NULL,
        auth_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'connected',
        username TEXT NOT NULL,
        display_name TEXT,
        avatar_url TEXT,
        instance_url TEXT,
        scopes TEXT NOT NULL DEFAULT '[]',
        secret_key_ref TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE git_remote_repo_links (
        workspace_id TEXT PRIMARY KEY REFERENCES project_workspaces(workspace_id),
        connection_id TEXT NOT NULL REFERENCES git_remote_connections(connection_id),
        repo_full_name TEXT NOT NULL,
        remote_url TEXT NOT NULL,
        default_branch TEXT NOT NULL DEFAULT 'main',
        last_synced_at INTEGER
      );

      CREATE INDEX idx_git_remote_conn_provider ON git_remote_connections(provider);
      CREATE INDEX idx_git_remote_conn_username ON git_remote_connections(username);
      CREATE INDEX idx_git_remote_links_conn ON git_remote_repo_links(connection_id);
      CREATE INDEX idx_git_remote_links_repo ON git_remote_repo_links(repo_full_name);
