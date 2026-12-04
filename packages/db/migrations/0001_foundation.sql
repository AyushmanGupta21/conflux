-- CONFLUX backend foundation (Phase 3, docs/plans/phase3-backend-plan.md §3).
-- Explicit SQL migration (docs/database.md #78). IDs are prefixed opaque strings
-- (docs/techstack.md #14). All timestamps are timestamptz.

-- ---------------------------------------------------------------------------
-- Identity (global, no tenant scoping)
-- ---------------------------------------------------------------------------
CREATE TABLE users (
  id            text PRIMARY KEY,
  email         text NOT NULL,
  display_name  text NOT NULL,
  avatar_url    text,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleted')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);
CREATE UNIQUE INDEX users_email_lower_key ON users (lower(email));

CREATE TABLE user_identities (
  id            text PRIMARY KEY,
  user_id       text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  issuer        text NOT NULL,
  subject       text NOT NULL,
  email         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz,
  UNIQUE (issuer, subject)
);
CREATE INDEX user_identities_user_idx ON user_identities (user_id);

CREATE TABLE auth_sessions (
  id                 text PRIMARY KEY,
  user_id            text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  device_id          text NOT NULL,
  device_name        text,
  client_version     text,
  refresh_token_hash text NOT NULL UNIQUE,
  token_family_id    text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  last_seen_at       timestamptz NOT NULL DEFAULT now(),
  idle_expires_at    timestamptz NOT NULL,
  expires_at         timestamptz NOT NULL,
  revoked_at         timestamptz,
  revoked_reason     text
);
CREATE INDEX auth_sessions_user_idx ON auth_sessions (user_id) WHERE revoked_at IS NULL;

-- Rotated-out refresh tokens, kept to detect reuse (docs/security.md #14).
CREATE TABLE auth_refresh_token_history (
  token_hash text PRIMARY KEY,
  session_id text NOT NULL REFERENCES auth_sessions (id) ON DELETE CASCADE,
  rotated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Tenancy
-- ---------------------------------------------------------------------------
CREATE TABLE organizations (
  id                  text PRIMARY KEY,
  name                text NOT NULL,
  slug                text NOT NULL UNIQUE,
  external_idp_org_id text UNIQUE,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  organization_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  user_id         text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role IN ('member', 'developer', 'reviewer', 'maintainer', 'admin', 'owner')),
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'invited')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);
CREATE INDEX memberships_user_idx ON memberships (user_id);

CREATE TABLE projects (
  id              text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name            text NOT NULL,
  slug            text NOT NULL,
  description     text,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  default_branch  text,
  -- Per-project event sequence, allocated transactionally (techstack.md #9, #52).
  event_sequence  bigint NOT NULL DEFAULT 0,
  version         integer NOT NULL DEFAULT 1,
  created_by      text NOT NULL REFERENCES users (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  archived_at     timestamptz,
  UNIQUE (organization_id, slug)
);
CREATE INDEX projects_org_created_idx ON projects (organization_id, created_at DESC, id DESC);

CREATE TABLE project_members (
  project_id      text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  user_id         text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  organization_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role IN ('member', 'developer', 'reviewer', 'maintainer', 'admin', 'owner')),
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'invited')),
  version         integer NOT NULL DEFAULT 1,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX project_members_user_idx ON project_members (user_id);

CREATE TABLE tasks (
  id                  text PRIMARY KEY,
  organization_id     text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id          text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  parent_task_id      text REFERENCES tasks (id) ON DELETE SET NULL,
  title               text NOT NULL,
  description         text,
  status              text NOT NULL DEFAULT 'backlog'
                        CHECK (status IN ('backlog', 'ready', 'in_progress', 'blocked', 'in_review', 'verifying', 'done', 'cancelled')),
  priority            text NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
  owner_user_id       text REFERENCES users (id),
  assigned_actor_type text CHECK (assigned_actor_type IN ('human', 'agent')),
  assigned_actor_id   text,
  intent_id           text,
  claim_id            text,
  blocked_reason      text,
  created_by_type     text NOT NULL CHECK (created_by_type IN ('human', 'agent', 'system')),
  created_by_id       text NOT NULL,
  version             integer NOT NULL DEFAULT 1,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  completed_at        timestamptz
);
CREATE INDEX tasks_project_status_idx ON tasks (project_id, status);
CREATE INDEX tasks_project_created_idx ON tasks (project_id, created_at DESC, id DESC);

-- ---------------------------------------------------------------------------
-- Durable event store + outbox (database.md #17-#21)
-- ---------------------------------------------------------------------------
CREATE TABLE project_events (
  project_id      text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  sequence        bigint NOT NULL,
  event_id        text NOT NULL UNIQUE,
  organization_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  event_type      text NOT NULL,
  schema_version  integer NOT NULL DEFAULT 1,
  actor_type      text NOT NULL CHECK (actor_type IN ('human', 'agent', 'system')),
  actor_id        text NOT NULL,
  causation_id    text,
  correlation_id  text,
  payload         jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, sequence)
);
CREATE INDEX project_events_project_created_idx ON project_events (project_id, created_at);
CREATE INDEX project_events_type_idx ON project_events (event_type);
CREATE INDEX project_events_correlation_idx ON project_events (correlation_id) WHERE correlation_id IS NOT NULL;

CREATE TABLE outbox (
  id              bigserial PRIMARY KEY,
  event_id        text NOT NULL UNIQUE,
  organization_id text NOT NULL,
  project_id      text NOT NULL,
  sequence        bigint NOT NULL,
  subject         text NOT NULL,
  payload         jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  attempts        integer NOT NULL DEFAULT 0,
  last_error      text,
  published_at    timestamptz
);
CREATE INDEX outbox_pending_idx ON outbox (next_attempt_at, id) WHERE published_at IS NULL;

CREATE TABLE idempotency_keys (
  actor_id        text NOT NULL,
  key             text NOT NULL,
  organization_id text,
  request_hash    text NOT NULL,
  response_status integer NOT NULL,
  response_body   jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  PRIMARY KEY (actor_id, key)
);
CREATE INDEX idempotency_keys_expiry_idx ON idempotency_keys (expires_at);

CREATE TABLE activity_items (
  id              text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id      text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  event_id        text NOT NULL,
  sequence        bigint NOT NULL,
  actor_type      text NOT NULL,
  actor_id        text NOT NULL,
  type            text NOT NULL,
  resource_type   text NOT NULL,
  resource_id     text NOT NULL,
  task_id         text,
  summary         text NOT NULL,
  metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX activity_items_project_created_idx ON activity_items (project_id, created_at DESC, id DESC);
CREATE INDEX activity_items_task_idx ON activity_items (task_id) WHERE task_id IS NOT NULL;

CREATE TABLE audit_logs (
  id              text PRIMARY KEY,
  organization_id text,
  actor_type      text NOT NULL,
  actor_id        text NOT NULL,
  action          text NOT NULL,
  resource_type   text NOT NULL,
  resource_id     text,
  status          text NOT NULL CHECK (status IN ('success', 'denied', 'failure')),
  request_id      text,
  ip_hash         text,
  metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_org_created_idx ON audit_logs (organization_id, created_at DESC);
