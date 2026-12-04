CREATE TABLE agent_intents (
        intent_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        agent_id TEXT NOT NULL REFERENCES agents(agent_id),
        agent_run_id TEXT NOT NULL REFERENCES agent_runs(run_id),
        goal TEXT NOT NULL,
        scope_json TEXT NOT NULL DEFAULT '{}',
        expected_outputs_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active',
        priority TEXT NOT NULL DEFAULT 'normal',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      );

      CREATE TABLE agent_claims (
        claim_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        agent_id TEXT NOT NULL REFERENCES agents(agent_id),
        agent_run_id TEXT NOT NULL REFERENCES agent_runs(run_id),
        intent_id TEXT REFERENCES agent_intents(intent_id),
        resource_type TEXT NOT NULL,
        resource_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        strength TEXT NOT NULL DEFAULT 'soft',
        expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE task_dependencies (
        dependency_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        dependency_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        severity TEXT NOT NULL DEFAULT 'normal',
        evidence_json TEXT NOT NULL DEFAULT '{}',
        detected_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE TABLE semantic_conflicts (
        conflict_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        conflict_type TEXT NOT NULL,
        resource_key TEXT NOT NULL,
        summary TEXT NOT NULL,
        suggestion TEXT,
        involved_run_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'open',
        detected_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE INDEX idx_agent_intents_project_id ON agent_intents(project_id);
      CREATE INDEX idx_agent_intents_agent_run_id ON agent_intents(agent_run_id);
      CREATE INDEX idx_agent_claims_project_id ON agent_claims(project_id);
      CREATE INDEX idx_agent_claims_resource_key ON agent_claims(resource_key);
      CREATE INDEX idx_agent_claims_agent_run_id ON agent_claims(agent_run_id);
      CREATE INDEX idx_task_dependencies_project_id ON task_dependencies(project_id);
      CREATE INDEX idx_task_dependencies_source ON task_dependencies(source_type, source_id);
      CREATE INDEX idx_task_dependencies_target ON task_dependencies(target_type, target_id);
      CREATE INDEX idx_semantic_conflicts_project_id ON semantic_conflicts(project_id);
      CREATE INDEX idx_semantic_conflicts_status ON semantic_conflicts(status);
