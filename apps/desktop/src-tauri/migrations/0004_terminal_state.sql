CREATE TABLE workspace_terminal_state (
        workspace_id TEXT PRIMARY KEY REFERENCES project_workspaces(workspace_id),
        state_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
