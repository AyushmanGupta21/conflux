CREATE TABLE verification_evidence (
        evidence_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        task_type TEXT NOT NULL,
        reviewer_id TEXT NOT NULL,
        decision TEXT NOT NULL,
        notes TEXT NOT NULL,
        commit_sha TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );

      CREATE INDEX idx_evidence_workspace ON verification_evidence(workspace_id);
      CREATE INDEX idx_evidence_task_type ON verification_evidence(task_type);
      CREATE INDEX idx_evidence_commit ON verification_evidence(commit_sha);
