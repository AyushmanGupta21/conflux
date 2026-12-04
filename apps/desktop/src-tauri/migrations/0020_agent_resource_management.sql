CREATE TABLE IF NOT EXISTS agent_resource_budgets (
        id TEXT PRIMARY KEY,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        max_cpu_percent INTEGER NOT NULL DEFAULT 85,
        max_memory_mb INTEGER NOT NULL DEFAULT 4096,
        max_processes INTEGER NOT NULL DEFAULT 5,
        max_tool_calls INTEGER NOT NULL DEFAULT 100,
        runtime_timeout_ms INTEGER NOT NULL DEFAULT 300000,
        max_network_requests INTEGER NOT NULL DEFAULT 200,
        max_disk_write_bytes INTEGER NOT NULL DEFAULT 1073741824,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_resource_violations (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        limit_val REAL NOT NULL,
        actual_val REAL NOT NULL,
        action TEXT NOT NULL,
        message TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_concurrency_queue (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'queued',
        queued_at INTEGER NOT NULL,
        started_at INTEGER,
        completed_at INTEGER,
        error TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_agent_resource_budgets_scope ON agent_resource_budgets(scope_type, scope_id);
      CREATE INDEX IF NOT EXISTS idx_agent_resource_violations_run ON agent_resource_violations(run_id);
      CREATE INDEX IF NOT EXISTS idx_agent_resource_violations_type ON agent_resource_violations(resource_type);
      CREATE INDEX IF NOT EXISTS idx_agent_concurrency_queue_status ON agent_concurrency_queue(status);
      CREATE INDEX IF NOT EXISTS idx_agent_concurrency_queue_priority ON agent_concurrency_queue(priority, queued_at);
      CREATE INDEX IF NOT EXISTS idx_agent_concurrency_queue_workspace ON agent_concurrency_queue(workspace_id);
