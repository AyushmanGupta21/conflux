-- Retention sweeper (cross-tenant, run by the worker process with role `conflux_worker`).
--
-- Until now expired changeset contents were dropped only when that project was read or
-- uploaded to (`purgeExpiredChangesets`, inside the reader's tenant transaction), published
-- outbox rows were kept forever, and expired idempotency keys were only removed when the same
-- key was reused. The sweeper does all three in small batches. The worker gets exactly what
-- that needs and nothing else: no file contents, no task titles, no rows it may not touch.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'conflux_worker') THEN
    -- Changesets: find those past retention and mark them expired (metadata row stays).
    GRANT SELECT (id, task_id, work_task_id, created_at, expires_at) ON run_changesets TO conflux_worker;
    GRANT UPDATE (expires_at) ON run_changesets TO conflux_worker;
    -- When the work item finished (no titles, descriptions or anything else).
    GRANT SELECT (id, status, completed_at, updated_at) ON tasks TO conflux_worker;
    -- Drop the contents of expired changesets (deleting needs no column but the key it matches).
    GRANT SELECT (changeset_id) ON run_changeset_files TO conflux_worker;
    GRANT DELETE ON run_changeset_files TO conflux_worker;
    -- Published outbox rows past the window (the worker already reads and marks the outbox).
    GRANT DELETE ON outbox TO conflux_worker;
    -- Expired idempotency keys (no response bodies are read).
    GRANT SELECT (actor_id, key, expires_at) ON idempotency_keys TO conflux_worker;
    GRANT DELETE ON idempotency_keys TO conflux_worker;
  END IF;
END $$;

-- Row policies for the worker, as narrow as the job: it sees finished tasks only, may only
-- set `expires_at` on changesets that have none yet, and may only delete the file contents of
-- changesets that are already marked expired. (The outbox already has `worker_publish`.)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'conflux_worker') THEN
    CREATE POLICY worker_retention_read ON tasks FOR SELECT TO conflux_worker
      USING (status IN ('done', 'cancelled'));
    CREATE POLICY worker_retention_read ON run_changesets FOR SELECT TO conflux_worker
      USING (true);
    CREATE POLICY worker_retention_expire ON run_changesets FOR UPDATE TO conflux_worker
      USING (expires_at IS NULL)
      WITH CHECK (expires_at IS NOT NULL);
    CREATE POLICY worker_retention_read ON run_changeset_files FOR SELECT TO conflux_worker
      USING (EXISTS (SELECT 1 FROM run_changesets c WHERE c.id = changeset_id AND c.expires_at IS NOT NULL));
    CREATE POLICY worker_retention_purge ON run_changeset_files FOR DELETE TO conflux_worker
      USING (EXISTS (SELECT 1 FROM run_changesets c WHERE c.id = changeset_id AND c.expires_at IS NOT NULL));
  END IF;
END $$;

-- The sweeps look only at what is still due, oldest first.
CREATE INDEX IF NOT EXISTS run_changesets_unexpired_idx ON run_changesets (created_at) WHERE expires_at IS NULL;
CREATE INDEX IF NOT EXISTS outbox_published_idx ON outbox (published_at) WHERE published_at IS NOT NULL;
