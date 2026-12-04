-- Team chat: people in a shared project talk to each other (collaboration.md).
--
-- One conversation per project, between people only. Agents neither read nor write it: the
-- desktop never hands chat messages to a model, so a teammate's message is never an
-- instruction to anyone's agent. Every project member reads and writes it (role "member" and
-- up); the author is always the caller. The live event (`chat.message`) and the activity
-- item carry the message id and author only; the text stays in this table.

CREATE TABLE chat_messages (
  id                text PRIMARY KEY,
  organization_id   text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id        text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  author_user_id    text NOT NULL REFERENCES users (id),
  body              text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (char_length(body) BETWEEN 1 AND 4000)
);
-- Ids are ULIDs (time-ordered): pages and "newer than" both walk this index.
CREATE INDEX chat_messages_project_idx ON chat_messages (project_id, id DESC);
CREATE INDEX chat_messages_author_idx ON chat_messages (project_id, author_user_id, created_at DESC);

ALTER TABLE chat_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON chat_messages
  USING (organization_id = ANY (conflux_current_org_ids()))
  WITH CHECK (organization_id = ANY (conflux_current_org_ids()));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'conflux_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON chat_messages TO conflux_app;
  END IF;
END $$;
