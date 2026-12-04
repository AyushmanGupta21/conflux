CREATE TABLE change_provenance (
        provenance_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        agent_name TEXT,
        agent_model TEXT,
        run_id TEXT,
        task_id TEXT,
        intent_id TEXT,
        tool_name TEXT,
        tool_call_id TEXT,
        target_type TEXT NOT NULL,
        target_identifier TEXT NOT NULL,
        action TEXT NOT NULL,
        before_state TEXT,
        after_state TEXT,
        verification_run_id TEXT,
        verification_status TEXT,
        git_commit_sha TEXT,
        git_branch TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        timestamp INTEGER NOT NULL
      );

      CREATE INDEX idx_provenance_workspace ON change_provenance(workspace_id);
      CREATE INDEX idx_provenance_target ON change_provenance(target_type, target_identifier);
      CREATE INDEX idx_provenance_run ON change_provenance(run_id);
      CREATE INDEX idx_provenance_task ON change_provenance(task_id);
      CREATE INDEX idx_provenance_commit ON change_provenance(git_commit_sha);
      CREATE INDEX idx_provenance_timestamp ON change_provenance(timestamp);
