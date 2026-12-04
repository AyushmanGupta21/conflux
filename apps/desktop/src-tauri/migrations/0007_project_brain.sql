CREATE TABLE project_brain (
        memory_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        knowledge_type TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        reason TEXT,
        source_type TEXT NOT NULL,
        source_id TEXT,
        confidence REAL NOT NULL DEFAULT 1.0,
        status TEXT NOT NULL DEFAULT 'active',
        superseded_by TEXT,
        related_files_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX idx_project_brain_project_id ON project_brain(project_id);
      CREATE INDEX idx_project_brain_workspace_id ON project_brain(workspace_id);
      CREATE INDEX idx_project_brain_knowledge_type ON project_brain(knowledge_type);
      CREATE INDEX idx_project_brain_status ON project_brain(status);
