-- CONFLUX local Postgres bootstrap (development only; fixed local-dev credentials).
-- Runs once on an empty data volume as the bootstrap superuser `conflux_owner`.
--
-- Roles (docs/plans/phase3-backend-plan.md §3):
--   conflux_owner   owns the schema, runs migrations (bypasses RLS as table owner)
--   conflux_app     API/realtime runtime role; row-level security applies
--   conflux_worker  outbox publisher / sweepers
CREATE ROLE conflux_app LOGIN PASSWORD 'conflux_app_dev' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
CREATE ROLE conflux_worker LOGIN PASSWORD 'conflux_worker_dev' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;

CREATE DATABASE conflux_test OWNER conflux_owner;

-- Keycloak (local OIDC provider) and Temporal keep their own databases.
CREATE ROLE keycloak LOGIN PASSWORD 'keycloak_dev';
CREATE DATABASE keycloak OWNER keycloak;
CREATE ROLE temporal LOGIN PASSWORD 'temporal_dev';
CREATE DATABASE temporal OWNER temporal;
CREATE DATABASE temporal_visibility OWNER temporal;
