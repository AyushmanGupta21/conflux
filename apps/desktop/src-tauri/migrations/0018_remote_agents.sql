CREATE TABLE IF NOT EXISTS remote_runners (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'offline',
        tags_json TEXT NOT NULL DEFAULT '[]',
        capabilities_json TEXT NOT NULL DEFAULT '[]',
        environment_json TEXT NOT NULL DEFAULT '{}',
        current_run_id TEXT,
        last_heartbeat_at INTEGER NOT NULL,
        registered_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS remote_capability_leases (
        id TEXT PRIMARY KEY,
        runner_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        token TEXT NOT NULL,
        allowed_capabilities_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active',
        issued_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS remote_execution_results (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        runner_id TEXT NOT NULL,
        lease_id TEXT NOT NULL,
        status TEXT NOT NULL,
        output_summary TEXT NOT NULL,
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        tool_calls_count INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        reconciled_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_remote_runners_status ON remote_runners(status);
      CREATE INDEX IF NOT EXISTS idx_remote_runners_heartbeat ON remote_runners(last_heartbeat_at);
      CREATE INDEX IF NOT EXISTS idx_remote_leases_runner ON remote_capability_leases(runner_id);
      CREATE INDEX IF NOT EXISTS idx_remote_leases_run ON remote_capability_leases(run_id);
      CREATE INDEX IF NOT EXISTS idx_remote_leases_status ON remote_capability_leases(status);
      CREATE INDEX IF NOT EXISTS idx_remote_leases_expires ON remote_capability_leases(expires_at);
      CREATE INDEX IF NOT EXISTS idx_remote_results_run ON remote_execution_results(run_id);
      CREATE INDEX IF NOT EXISTS idx_remote_results_runner ON remote_execution_results(runner_id);
