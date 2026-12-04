CREATE TABLE IF NOT EXISTS execution_placements (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT,
        target_mode TEXT NOT NULL,
        actual_mode TEXT NOT NULL,
        target_runner_id TEXT,
        fallback_occurred INTEGER NOT NULL DEFAULT 0,
        fallback_reason TEXT,
        explanation TEXT NOT NULL,
        evaluation_json TEXT NOT NULL,
        hybrid_plan_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS placement_policies (
        workspace_id TEXT PRIMARY KEY,
        default_mode TEXT NOT NULL DEFAULT 'local',
        strict_privacy INTEGER NOT NULL DEFAULT 1,
        max_local_cpu_percent INTEGER NOT NULL DEFAULT 85,
        max_local_memory_mb INTEGER NOT NULL DEFAULT 4096,
        prefer_gpu_remote INTEGER NOT NULL DEFAULT 1,
        allow_fallbacks INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_execution_placements_run ON execution_placements(run_id);
      CREATE INDEX IF NOT EXISTS idx_execution_placements_task ON execution_placements(task_id);
      CREATE INDEX IF NOT EXISTS idx_execution_placements_target ON execution_placements(target_mode);
      CREATE INDEX IF NOT EXISTS idx_execution_placements_actual ON execution_placements(actual_mode);
      CREATE INDEX IF NOT EXISTS idx_execution_placements_fallback ON execution_placements(fallback_occurred);
      CREATE INDEX IF NOT EXISTS idx_execution_placements_created ON execution_placements(created_at);
