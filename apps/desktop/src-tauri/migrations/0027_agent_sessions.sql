-- Agent sessions: every agent is a general agent the person gives tasks to, one chat each
-- (like several chat sessions in VS Code or Antigravity), and sessions work together. The
-- fixed "General Coding Agent" / "QA Agent" pair is gone.

-- Closing a session keeps its runs and history; it just leaves the list.
ALTER TABLE agents ADD COLUMN archived_at INTEGER;

-- A run's final answer, so a follow-up task in the same session knows what came before.
ALTER TABLE agent_runs ADD COLUMN summary TEXT;

-- The two seeded agents become ordinary sessions. Only the exact seeded pair is touched;
-- agents people created themselves keep their names, roles and capabilities.
UPDATE agents
   SET name = 'Agent 1', updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE name = 'General Coding Agent' AND role = 'general';

UPDATE agents
   SET name = 'Agent 2',
       role = 'general',
       capabilities_json = '["fs:read","fs:write","exec:run","git:read","git:write"]',
       updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE name = 'QA Agent' AND role = 'qa';
