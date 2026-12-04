-- Slice 7 (docs/plans/multi-device-agents.md): changesets between devices.
-- Uploads that could not reach the server yet (retried with the same idempotency key when the
-- realtime channel is back; the server accepts them up to 24 h after the run completed).
CREATE TABLE IF NOT EXISTS team_changeset_outbox (
        run_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        body_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
-- Teammates' changesets this device applied to a workspace (paths and outcomes only).
CREATE TABLE IF NOT EXISTS team_applied_changesets (
        changeset_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        status TEXT NOT NULL,
        files_json TEXT NOT NULL,
        applied_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, changeset_id)
      );
CREATE INDEX IF NOT EXISTS idx_team_applied_changesets_project ON team_applied_changesets(project_id);
