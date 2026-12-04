CREATE TABLE IF NOT EXISTS collab_docs (
        document_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        path TEXT NOT NULL,
        state BLOB NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_collab_docs_project_path ON collab_docs(project_id, path);
