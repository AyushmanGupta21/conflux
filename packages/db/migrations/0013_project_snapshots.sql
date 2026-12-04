-- Project snapshots: "Get project files from a teammate" (docs/plans/multi-device-agents.md,
-- "Project snapshots"; database.md; collaboration.md).
--
-- A member publishes a snapshot of their folder: a manifest (path, sha256, size,
-- exec_sensitive) plus a withheld list (path and reason only). File contents are stored once
-- per project, addressed by their sha256, gzip-compressed, so re-publishing only uploads what
-- changed. A teammate's device copies the files exactly (byte-equal, verified by sha256).
-- The server only relays: it validates, stores and serves; it never runs or interprets.
-- Contents are teammate data: never put into events, logs or activity. Each member keeps
-- their latest 3 snapshots per project; contents no snapshot references are dropped.

CREATE TABLE project_snapshot_blobs (
  organization_id   text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id        text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  -- sha256 of the UTF-8 bytes, computed by the server.
  sha256            text NOT NULL,
  size              integer NOT NULL,
  content           bytea NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, sha256),
  CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  CHECK (size >= 0)
);

CREATE TABLE project_snapshots (
  id                text PRIMARY KEY,
  organization_id   text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id        text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  -- The member whose folder this is; always the caller who published it.
  author_user_id    text NOT NULL REFERENCES users (id),
  file_count        integer NOT NULL,
  total_bytes       bigint NOT NULL,
  -- Files the device did not upload, and why: [{ "path": "...", "reason": "secret" }].
  withheld          jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (file_count BETWEEN 0 AND 3000),
  CHECK (total_bytes >= 0),
  CHECK (jsonb_typeof(withheld) = 'array' AND jsonb_array_length(withheld) <= 2000)
);
CREATE INDEX project_snapshots_author_idx ON project_snapshots (project_id, author_user_id, created_at DESC);

CREATE TABLE project_snapshot_files (
  snapshot_id       text NOT NULL REFERENCES project_snapshots (id) ON DELETE CASCADE,
  organization_id   text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id        text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  -- Project-relative, forward slashes, validated by the API (no traversal, .git, .conflux, ':').
  path              text NOT NULL,
  sha256            text NOT NULL,
  size              integer NOT NULL,
  -- Files that can run code on the receiving device: a person approves writing them there.
  exec_sensitive    boolean NOT NULL DEFAULT false,
  PRIMARY KEY (snapshot_id, path),
  FOREIGN KEY (project_id, sha256) REFERENCES project_snapshot_blobs (project_id, sha256),
  CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  CHECK (size >= 0)
);
CREATE UNIQUE INDEX project_snapshot_files_path_ci ON project_snapshot_files (snapshot_id, lower(path));
CREATE INDEX project_snapshot_files_blob_idx ON project_snapshot_files (project_id, sha256);

ALTER TABLE project_snapshot_blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_snapshot_blobs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON project_snapshot_blobs
  USING (organization_id = ANY (conflux_current_org_ids()))
  WITH CHECK (organization_id = ANY (conflux_current_org_ids()));

ALTER TABLE project_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON project_snapshots
  USING (organization_id = ANY (conflux_current_org_ids()))
  WITH CHECK (organization_id = ANY (conflux_current_org_ids()));

ALTER TABLE project_snapshot_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_snapshot_files FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON project_snapshot_files
  USING (organization_id = ANY (conflux_current_org_ids()))
  WITH CHECK (organization_id = ANY (conflux_current_org_ids()));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'conflux_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON project_snapshot_blobs TO conflux_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON project_snapshots TO conflux_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON project_snapshot_files TO conflux_app;
  END IF;
END $$;
