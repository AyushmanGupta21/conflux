CREATE TABLE IF NOT EXISTS agent_checkpoints (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        checkpoint_type TEXT NOT NULL,
        state_snapshot TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_tracked_processes (
        pid INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL,
        command TEXT NOT NULL,
        spawned_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'tracked',
        reaped_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_agent_checkpoints_run ON agent_checkpoints(run_id);
      CREATE INDEX IF NOT EXISTS idx_agent_checkpoints_step ON agent_checkpoints(run_id, step_index);
      CREATE INDEX IF NOT EXISTS idx_agent_checkpoints_created ON agent_checkpoints(created_at);
      CREATE INDEX IF NOT EXISTS idx_agent_tracked_processes_run ON agent_tracked_processes(run_id);
      CREATE INDEX IF NOT EXISTS idx_agent_tracked_processes_status ON agent_tracked_processes(status);
