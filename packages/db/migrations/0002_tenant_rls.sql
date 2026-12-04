-- Row-level security as defense in depth (docs/techstack.md #59, docs/security.md #132, #257).
-- Application code always scopes queries explicitly; RLS makes a missed filter return
-- nothing instead of another tenant's rows. `withTenantTx` sets `app.org_ids` and
-- `app.user_id` per transaction (set_config(..., true) = SET LOCAL), so the settings
-- never leak across pooled connections.

CREATE FUNCTION conflux_current_org_ids() RETURNS text[]
  LANGUAGE sql STABLE
  AS $$ SELECT string_to_array(nullif(current_setting('app.org_ids', true), ''), ',') $$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['organizations', 'memberships', 'projects', 'project_members', 'tasks',
                           'project_events', 'activity_items', 'outbox']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

CREATE POLICY tenant_isolation ON organizations
  USING (id = ANY (conflux_current_org_ids()))
  WITH CHECK (id = ANY (conflux_current_org_ids()));

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['projects', 'project_members', 'tasks', 'project_events',
                           'activity_items', 'outbox']
  LOOP
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (organization_id = ANY (conflux_current_org_ids())) '
      'WITH CHECK (organization_id = ANY (conflux_current_org_ids()))', t);
  END LOOP;
END $$;

-- A user can always see their own memberships (how the API discovers which org ids
-- to scope to); other members' rows are visible only inside an authorized org.
CREATE POLICY tenant_isolation ON memberships
  USING (organization_id = ANY (conflux_current_org_ids())
         OR user_id = nullif(current_setting('app.user_id', true), ''))
  WITH CHECK (organization_id = ANY (conflux_current_org_ids()));

-- Runtime roles. The app role never owns tables, so FORCE RLS always applies to it.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'conflux_app') THEN
    GRANT USAGE ON SCHEMA public TO conflux_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO conflux_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO conflux_app;
    GRANT EXECUTE ON FUNCTION conflux_current_org_ids() TO conflux_app;
    -- Schema bookkeeping is owner-only.
    REVOKE ALL ON TABLE schema_migrations FROM conflux_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'conflux_worker') THEN
    GRANT USAGE ON SCHEMA public TO conflux_worker;
    -- The outbox publisher works across tenants: it reads committed events and marks
    -- them published. It gets exactly that and nothing else (plan §3).
    GRANT SELECT, UPDATE ON outbox TO conflux_worker;
    GRANT SELECT ON project_events TO conflux_worker;
    GRANT EXECUTE ON FUNCTION conflux_current_org_ids() TO conflux_worker;
  END IF;
END $$;

-- Worker bypass is scoped to the two tables it needs, via explicit policies.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'conflux_worker') THEN
    CREATE POLICY worker_publish ON outbox TO conflux_worker USING (true) WITH CHECK (true);
    CREATE POLICY worker_read ON project_events TO conflux_worker USING (true);
  END IF;
END $$;
