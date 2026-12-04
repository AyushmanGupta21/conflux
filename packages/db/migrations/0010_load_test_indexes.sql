-- Indexes found missing by the load test (docs/ops/load-test.md): sequential scans that grow
-- with the history of a project, on hot agent paths.

-- A run's claims regardless of status (changeset upload checks the paths its run claimed;
-- work context lists what a finished run touched). `claims_run_idx` covers active ones only,
-- and released/expired claims are kept, so these scanned the whole table.
CREATE INDEX IF NOT EXISTS claims_run_all_idx ON claims (run_id);

-- "This agent's running run" (start, next-task, subtasks, messages): agent_runs had no index
-- on agent_id apart from the failed-run cool-down.
CREATE INDEX IF NOT EXISTS agent_runs_agent_running_idx ON agent_runs (agent_id) WHERE status = 'running';
