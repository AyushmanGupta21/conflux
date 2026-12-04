-- Agents of different members working on one piece of work (docs/plans/multi-device-agents.md,
-- slice 6; agent-system.md #101-#102, #291; collaboration.md #95; security.md #83-#84).
--
-- A work item is a task with subtasks (`tasks.parent_task_id`, already in 0001); this index
-- serves "the subtasks of a work item". Agent messages are durable, project-visible notes
-- between agents (and from people to agents): never a hidden side channel, always linked to
-- the work item, the sender's task and run. Message bodies are teammate data: every client
-- shows them as text and gives them to a model only as untrusted content.

CREATE INDEX IF NOT EXISTS tasks_parent_idx ON tasks (parent_task_id) WHERE parent_task_id IS NOT NULL;

CREATE TABLE agent_messages (
  id                text PRIMARY KEY,
  organization_id   text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id        text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  -- agent | human. The sending member is always recorded (an agent acts for its owner).
  from_type         text NOT NULL,
  from_agent_id     text REFERENCES agents (id) ON DELETE CASCADE,
  from_user_id      text NOT NULL REFERENCES users (id),
  -- One agent, or (when NULL) everyone working on `work_task_id`.
  to_agent_id       text REFERENCES agents (id) ON DELETE CASCADE,
  work_task_id      text REFERENCES tasks (id) ON DELETE SET NULL,
  -- What the sender was doing when it wrote (provenance).
  task_id           text REFERENCES tasks (id) ON DELETE SET NULL,
  run_id            text REFERENCES agent_runs (id) ON DELETE SET NULL,
  -- note | question | answer | dependency_notice
  message_type      text NOT NULL DEFAULT 'note',
  body              text NOT NULL,
  -- Direct messages: when the recipient's device took it into the agent's context.
  delivered_at      timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (to_agent_id IS NOT NULL OR work_task_id IS NOT NULL),
  CHECK (from_type IN ('agent', 'human')),
  CHECK (from_type = 'human' OR from_agent_id IS NOT NULL),
  CHECK (char_length(body) BETWEEN 1 AND 2000)
);
CREATE INDEX agent_messages_project_idx ON agent_messages (project_id, created_at DESC, id DESC);
CREATE INDEX agent_messages_work_idx ON agent_messages (work_task_id, created_at) WHERE work_task_id IS NOT NULL;
CREATE INDEX agent_messages_to_idx ON agent_messages (to_agent_id) WHERE to_agent_id IS NOT NULL AND delivered_at IS NULL;
CREATE INDEX agent_messages_from_agent_idx ON agent_messages (from_agent_id, created_at) WHERE from_agent_id IS NOT NULL;

ALTER TABLE agent_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_messages
  USING (organization_id = ANY (conflux_current_org_ids()))
  WITH CHECK (organization_id = ANY (conflux_current_org_ids()));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'conflux_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON agent_messages TO conflux_app;
  END IF;
END $$;
