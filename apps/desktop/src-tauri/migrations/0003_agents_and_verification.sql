CREATE TABLE agents (
        agent_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        runtime_type TEXT NOT NULL DEFAULT 'local',
        status TEXT NOT NULL DEFAULT 'idle',
        owner_user_id TEXT NOT NULL DEFAULT 'local_user',
        current_task_id TEXT,
        current_intent_id TEXT,
        capabilities_json TEXT NOT NULL DEFAULT '[]',
        permissions_json TEXT NOT NULL DEFAULT '{}',
        server_version INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_heartbeat_at INTEGER
      );

      CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'backlog',
        assigned_agent_id TEXT REFERENCES agents(agent_id),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE agent_runs (
        run_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agents(agent_id),
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        status TEXT NOT NULL DEFAULT 'pending',
        model_provider TEXT NOT NULL DEFAULT 'mock',
        model_name TEXT NOT NULL DEFAULT 'mock-v1',
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        execution_metadata_json TEXT NOT NULL DEFAULT '{}',
        failure_code TEXT,
        failure_message TEXT
      );

      CREATE TABLE agent_tool_calls (
        tool_call_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES agent_runs(run_id),
        tool_name TEXT NOT NULL,
        arguments_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        started_at INTEGER NOT NULL,
        completed_at INTEGER,
        result_json TEXT,
        error_message TEXT
      );

      CREATE TABLE verification_runs (
        job_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        task_type TEXT NOT NULL,
        command TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        output TEXT NOT NULL DEFAULT '',
        exit_code INTEGER,
        started_at INTEGER NOT NULL,
        ended_at INTEGER
      );

      CREATE INDEX idx_agents_project_id ON agents(project_id);
      CREATE INDEX idx_tasks_project_id ON tasks(project_id);
      CREATE INDEX idx_agent_runs_project_id ON agent_runs(project_id);
      CREATE INDEX idx_agent_runs_agent_id ON agent_runs(agent_id);
      CREATE INDEX idx_agent_tool_calls_run_id ON agent_tool_calls(run_id);
      CREATE INDEX idx_verification_runs_workspace_id ON verification_runs(workspace_id);
