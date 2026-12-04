-- Changesets between devices (docs/plans/multi-device-agents.md, slice 7; database.md #2, #69;
-- security.md #201, #235; collaboration.md #143-#146).
--
-- When an agent run on one member's device changes files, its device uploads what changed
-- (each file before and after, as text) so a teammate's device can apply the same change to
-- its own checkout without a git remote. The server only relays: it validates, stores and
-- serves the change; it never runs or interprets it. File contents are teammate data, kept
-- gzip-compressed, never put into events, logs or activity, and dropped 30 days after the
-- work item is done (the metadata row stays). Each project decides whether its agents'
-- changes are shared at all (owners and admins; on by default).

ALTER TABLE projects ADD COLUMN share_agent_changes boolean NOT NULL DEFAULT true;

CREATE TABLE run_changesets (
  id                text PRIMARY KEY,
  organization_id   text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id        text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  -- One changeset per run (a retried upload is an idempotent replay or 409).
  run_id            text NOT NULL UNIQUE REFERENCES agent_runs (id) ON DELETE CASCADE,
  task_id           text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  agent_id          text NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  owner_user_id     text NOT NULL REFERENCES users (id),
  -- The work item the run's task belongs to (retention and work context); NULL for a lone task.
  work_task_id      text REFERENCES tasks (id) ON DELETE SET NULL,
  -- complete: everything the run changed; partial: what it changed before it stopped.
  kind              text NOT NULL,
  file_count        integer NOT NULL,
  total_bytes       integer NOT NULL,
  -- The commit the device's checkout was on (informational; applying never needs it).
  base_commit       text,
  -- Files the device did not upload, and why: [{ "path": "...", "reason": "secret" }].
  withheld          jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Where the file contents live (`pg`: run_changeset_files.base_text / after_text).
  storage_provider  text NOT NULL DEFAULT 'pg',
  created_at        timestamptz NOT NULL DEFAULT now(),
  -- Set when the contents were dropped (30 days after the work item was done).
  expires_at        timestamptz,
  CHECK (kind IN ('complete', 'partial')),
  CHECK (file_count BETWEEN 0 AND 50),
  CHECK (total_bytes >= 0),
  CHECK (base_commit IS NULL OR base_commit ~ '^[0-9a-f]{7,64}$'),
  CHECK (jsonb_typeof(withheld) = 'array' AND jsonb_array_length(withheld) <= 100)
);
CREATE INDEX run_changesets_task_idx ON run_changesets (project_id, task_id);
CREATE INDEX run_changesets_work_idx ON run_changesets (project_id, work_task_id) WHERE work_task_id IS NOT NULL;

CREATE TABLE run_changeset_files (
  changeset_id      text NOT NULL REFERENCES run_changesets (id) ON DELETE CASCADE,
  organization_id   text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  -- Project-relative, forward slashes, validated by the API (no traversal, .git, .conflux, ':').
  path              text NOT NULL,
  -- create | modify | delete
  op                text NOT NULL,
  -- The file before the run (modify, delete) and after it (create, modify): sha256 of the
  -- UTF-8 bytes, computed by the server, and the gzip-compressed text.
  base_sha256       text,
  base_text         bytea,
  after_sha256      text,
  after_text        bytea,
  -- UTF-8 bytes of the file after the run (before it, for a delete).
  size              integer NOT NULL,
  -- Files that can run code on the receiving device (scripts, manifests, CI, editor tasks):
  -- a person approves applying them there.
  exec_sensitive    boolean NOT NULL DEFAULT false,
  PRIMARY KEY (changeset_id, path),
  CHECK (op IN ('create', 'modify', 'delete')),
  CHECK (size >= 0),
  CHECK (base_sha256 IS NULL OR base_sha256 ~ '^[0-9a-f]{64}$'),
  CHECK (after_sha256 IS NULL OR after_sha256 ~ '^[0-9a-f]{64}$'),
  CHECK (op = 'delete' OR after_sha256 IS NOT NULL),
  CHECK (op <> 'delete' OR after_sha256 IS NULL),
  CHECK (op = 'create' OR base_sha256 IS NOT NULL)
);
-- One entry per file, whatever its casing (src/A.ts and src/a.ts are one file on Windows).
CREATE UNIQUE INDEX run_changeset_files_path_ci ON run_changeset_files (changeset_id, lower(path));

ALTER TABLE run_changesets ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_changesets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON run_changesets
  USING (organization_id = ANY (conflux_current_org_ids()))
  WITH CHECK (organization_id = ANY (conflux_current_org_ids()));

ALTER TABLE run_changeset_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_changeset_files FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON run_changeset_files
  USING (organization_id = ANY (conflux_current_org_ids()))
  WITH CHECK (organization_id = ANY (conflux_current_org_ids()));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'conflux_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON run_changesets TO conflux_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON run_changeset_files TO conflux_app;
  END IF;
END $$;
