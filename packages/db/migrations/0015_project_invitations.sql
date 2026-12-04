-- Project invitations (collaboration.md): adding someone to a shared project is an invitation
-- they accept, never an instant membership. A mistyped email can no longer put a stranger in
-- a project: nobody joins until they say yes, and the inviter can cancel before that.
--
-- The invitee is not in the project's organization yet, so tenant isolation would hide the
-- row from them. They may read (and decline, i.e. delete) their own invitations: the same
-- shape as `memberships`, where a user always sees their own rows. Writing still needs the
-- organization in scope; the API accepts an invitation only after reading it as the invitee.
-- The project name and inviter name are copied here because the invitee cannot read the
-- project or its members before accepting.

CREATE TABLE project_invitations (
  id                text PRIMARY KEY,
  organization_id   text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id        text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  invitee_user_id   text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role              text NOT NULL,
  invited_by        text NOT NULL REFERENCES users (id),
  project_name      text NOT NULL,
  inviter_name      text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL,
  UNIQUE (project_id, invitee_user_id),
  CHECK (role IN ('member', 'developer', 'reviewer', 'maintainer', 'admin', 'owner')),
  CHECK (expires_at > created_at)
);
CREATE INDEX project_invitations_invitee_idx ON project_invitations (invitee_user_id, created_at DESC);

ALTER TABLE project_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON project_invitations
  USING (organization_id = ANY (conflux_current_org_ids())
         OR invitee_user_id = nullif(current_setting('app.user_id', true), ''))
  WITH CHECK (organization_id = ANY (conflux_current_org_ids()));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'conflux_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON project_invitations TO conflux_app;
  END IF;
END $$;
