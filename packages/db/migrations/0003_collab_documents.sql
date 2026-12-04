-- Collaborative documents (TASK-COLLAB-008..010, database.md #54-#55, collaboration.md #207-#208).
-- One Yjs document per project-relative file path. Updates are appended before they are
-- acknowledged; periodic compaction folds them into a snapshot row.

CREATE TABLE collab_documents (
  id              text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id      text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  path            text NOT NULL,
  created_by      text NOT NULL REFERENCES users (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, path)
);

CREATE TABLE collab_document_updates (
  document_id     text NOT NULL REFERENCES collab_documents (id) ON DELETE CASCADE,
  seq             bigserial,
  organization_id text NOT NULL,
  update          bytea NOT NULL,
  actor_id        text NOT NULL,
  -- true for compaction snapshots (the merged state of every earlier update)
  is_snapshot     boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, seq)
);

ALTER TABLE collab_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE collab_documents FORCE ROW LEVEL SECURITY;
ALTER TABLE collab_document_updates ENABLE ROW LEVEL SECURITY;
ALTER TABLE collab_document_updates FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON collab_documents
  USING (organization_id = ANY (conflux_current_org_ids()))
  WITH CHECK (organization_id = ANY (conflux_current_org_ids()));
CREATE POLICY tenant_isolation ON collab_document_updates
  USING (organization_id = ANY (conflux_current_org_ids()))
  WITH CHECK (organization_id = ANY (conflux_current_org_ids()));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'conflux_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON collab_documents, collab_document_updates TO conflux_app;
    GRANT USAGE, SELECT ON SEQUENCE collab_document_updates_seq_seq TO conflux_app;
  END IF;
END $$;
