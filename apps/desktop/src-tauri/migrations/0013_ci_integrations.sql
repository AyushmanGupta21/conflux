CREATE TABLE ci_runs (
        run_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        provider TEXT NOT NULL,
        connection_id TEXT,
        external_run_id TEXT NOT NULL,
        pipeline_name TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        branch TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        conclusion TEXT,
        html_url TEXT,
        trigger_actor TEXT,
        jobs_json TEXT NOT NULL DEFAULT '[]',
        started_at INTEGER NOT NULL,
        completed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE ci_job_logs (
        log_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES ci_runs(run_id),
        job_id TEXT NOT NULL,
        log_content TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        captured_at INTEGER NOT NULL
      );

      CREATE INDEX idx_ci_runs_workspace_sha ON ci_runs(workspace_id, commit_sha);
      CREATE INDEX idx_ci_runs_workspace_status ON ci_runs(workspace_id, status);
      CREATE INDEX idx_ci_runs_provider ON ci_runs(provider);
      CREATE INDEX idx_ci_job_logs_run_job ON ci_job_logs(run_id, job_id);
