-- Task requirements and capability-aware pickup (docs/plans/multi-device-agents.md, slice 8;
-- agent-system.md #5 roles do not grant access, tools are capability-based).
--
-- A task may say which agent capabilities doing it takes (`fs:write` to change files,
-- `exec:run` to run tests, ...; the desktop's agent capability vocabulary). `next-task` only
-- offers an agent tasks whose requirements are a subset of the capabilities its device
-- declared when registering it. Empty = any agent can do it (every task before this
-- migration). An agent that has not declared capabilities (`capabilities IS NULL`, desktops
-- before this change) matches every task. The vocabulary is checked by the API, not here, so
-- a new capability needs no migration; the size caps are enforced in both places.

ALTER TABLE tasks ADD COLUMN required_capabilities text[] NOT NULL DEFAULT '{}';
ALTER TABLE tasks ADD CONSTRAINT tasks_required_capabilities_size CHECK (cardinality(required_capabilities) <= 8);

ALTER TABLE agents ADD COLUMN capabilities text[];
ALTER TABLE agents ADD CONSTRAINT agents_capabilities_size CHECK (capabilities IS NULL OR cardinality(capabilities) <= 16);

-- next-task skips a task for the agent whose run on it just failed (a cool-down), so other
-- capable agents get it first: "did this agent fail this task recently".
CREATE INDEX IF NOT EXISTS agent_runs_failed_idx ON agent_runs (agent_id, task_id, ended_at) WHERE status = 'failed';
