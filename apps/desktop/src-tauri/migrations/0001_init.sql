CREATE TABLE projects (
        project_id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        name TEXT NOT NULL,
        slug TEXT,
        description TEXT,
        server_version INTEGER NOT NULL DEFAULT 0,
        last_server_sequence INTEGER NOT NULL DEFAULT 0,
        local_updated_at INTEGER NOT NULL,
        server_updated_at INTEGER,
        archived INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE project_workspaces (
        workspace_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        local_path TEXT NOT NULL,
        workspace_name TEXT NOT NULL,
        git_root TEXT,
        created_at INTEGER NOT NULL,
        last_opened_at INTEGER NOT NULL,
        file_index_version INTEGER NOT NULL DEFAULT 0,
        watcher_state TEXT NOT NULL DEFAULT 'stopped'
      );

      CREATE UNIQUE INDEX project_workspaces_local_path_unique ON project_workspaces(local_path);
