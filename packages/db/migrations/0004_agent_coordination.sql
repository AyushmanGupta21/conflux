-- Multi-device agent coordination (docs/plans/multi-device-agents.md; database.md #12-#13;
-- api.md #17-#23). Agents run on each member's device; these tables are the shared
-- coordination state every device reads and writes: who the agents are, what they are
-- running, which files they hold, and which tasks wait on which.

CREATE TABLE agents (
  id                text PRIMARY KEY,
  organization_id   text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id        text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  owner_user_id     text NOT NULL REFERENCES users (id),
  -- The device and the device-local agent id this row mirrors.
  device_id         text NOT NULL,
  client_agent_id   text NOT NULL,
  name              text NOT NULL,
  role              text NOT NULL,
  status            text NOT NULL DEFAULT 'idle',
  current_task_id   text,
  current_run_id    text,
  last_heartbeat_at timestamptz NOT NULL DEFAULT now(),
  version           integer NOT NULL DEFAULT 1,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, owner_user_id, device_id, client_agent_id)
);
CREATE INDEX agents_project_idx ON agents (project_id);

CREATE TABLE agent_runs (
  id                text PRIMARY KEY,
  organization_id   text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id        text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  agent_id          text NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  task_id           text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  -- running | completed | failed | cancelled | handed_off | abandoned
  status            text NOT NULL DEFAULT 'running',
  summary           text,
  handoff_note      text,
  failure_message   text,
  -- The run this one continues (handoff chain).
  continues_run_id  text,
  started_at        timestamptz NOT NULL DEFAULT now(),
  ended_at          timestamptz
);
CREATE INDEX agent_runs_project_idx ON agent_runs (project_id, started_at DESC);
CREATE INDEX agent_runs_task_idx ON agent_runs (task_id, started_at DESC);

CREATE TABLE claims (
  id                text PRIMARY KEY,
  organization_id   text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id        text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  actor_type        text NOT NULL,
  actor_id          text NOT NULL,
  owner_user_id     text NOT NULL REFERENCES users (id),
  run_id            text REFERENCES agent_runs (id) ON DELETE CASCADE,
  task_id           text REFERENCES tasks (id) ON DELETE SET NULL,
  resource_type     text NOT NULL,
  resource_key      text NOT NULL,
  -- active | released | expired
  status            text NOT NULL DEFAULT 'active',
  expires_at        timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX claims_resource_idx ON claims (project_id, resource_type, resource_key) WHERE status = 'active';
CREATE INDEX claims_run_idx ON claims (run_id) WHERE status = 'active';

CREATE TABLE dependencies (
  id                text PRIMARY KEY,
  organization_id   text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id        text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  -- source waits on target (database.md #13: source → target).
  source_type       text NOT NULL,
  source_id         text NOT NULL,
  target_type       text NOT NULL,
  target_id         text NOT NULL,
  dependency_type   text NOT NULL DEFAULT 'blocks',
  -- pending | satisfied
  status            text NOT NULL DEFAULT 'pending',
  created_by_type   text NOT NULL,
  created_by_id     text NOT NULL,
  detected_at       timestamptz NOT NULL DEFAULT now(),
  resolved_at       timestamptz,
  UNIQUE (project_id, source_type, source_id, target_type, target_id)
);
CREATE INDEX dependencies_target_idx ON dependencies (project_id, target_type, target_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['agents', 'agent_runs', 'claims', 'dependencies'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (organization_id = ANY (conflux_current_org_ids())) '
      'WITH CHECK (organization_id = ANY (conflux_current_org_ids()))', t);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'conflux_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON agents, agent_runs, claims, dependencies TO conflux_app;
  END IF;
END $$;
