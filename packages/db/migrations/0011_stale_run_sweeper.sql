-- Stale-run sweeper discovery (apps/api/src/maintenance/staleRunSweeper.ts).
--
-- The worker only finds which projects have a running run whose agent stopped heart-beating:
-- ids, status and the heartbeat time, nothing else. The handoff itself runs on the app role
-- inside that organisation's tenant transaction, with the same code and events as next-task.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'conflux_worker') THEN
    GRANT SELECT (id, organization_id, project_id, agent_id, status) ON agent_runs TO conflux_worker;
    GRANT SELECT (id, last_heartbeat_at) ON agents TO conflux_worker;
    CREATE POLICY worker_stale_runs ON agent_runs FOR SELECT TO conflux_worker USING (status = 'running');
    CREATE POLICY worker_stale_runs ON agents FOR SELECT TO conflux_worker USING (true);
  END IF;
END $$;
