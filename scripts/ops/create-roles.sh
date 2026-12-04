#!/usr/bin/env bash
# Creates (or re-passwords) the CONFLUX Postgres roles and database. Idempotent.
#
# Roles (packages/db/migrations/0002_tenant_rls.sql, docs/ops/production-deployment.md "Roles"):
#   conflux_owner   owns the database and schema; runs migrations only (DATABASE_OWNER_URL)
#   conflux_app     API runtime; row-level security applies          (DATABASE_URL)
#   conflux_worker  outbox publisher; SELECT/UPDATE outbox only      (WORKER_DATABASE_URL)
#
# Run BEFORE the first migration: the migrations grant privileges to conflux_app and
# conflux_worker only if those roles already exist (0002_tenant_rls.sql:47-74).
#
# Re-running with new passwords rotates them (ALTER ROLE ... PASSWORD).
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/ops/create-roles.sh [--database NAME] [--help]

Connects as a Postgres administrator using the standard libpq environment
(PGHOST, PGPORT, PGUSER, PGPASSWORD or PGPASSFILE). Nothing secret is passed on
a command line: SQL and passwords are sent on stdin.

Required environment:
  CONFLUX_OWNER_PASSWORD    password for conflux_owner
  CONFLUX_APP_PASSWORD      password for conflux_app
  CONFLUX_WORKER_PASSWORD   password for conflux_worker
    (16+ characters from [A-Za-z0-9._~-] so they can be used in URLs unescaped;
     e.g. `openssl rand -hex 32`)

Optional environment:
  PSQL   psql command to use (default: psql). For the compose stack:
         PSQL="docker compose -f infra/production/docker-compose.prod.yml exec -T postgres psql -U postgres"

Options:
  --database NAME   database to create/own (default: conflux)
  --help            show this help
EOF
}

database="conflux"
while [ $# -gt 0 ]; do
  case "$1" in
    --database) database="${2:?--database needs a value}"; shift 2 ;;
    --help|-h) usage; exit 0 ;;
    *) echo "create-roles: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if ! [[ "$database" =~ ^[a-z_][a-z0-9_]{0,62}$ ]]; then
  echo "create-roles: invalid database name: $database" >&2
  exit 2
fi

check_password() {
  local name="$1" value="${!1:-}"
  if [ -z "$value" ]; then
    echo "create-roles: $name is not set" >&2
    exit 2
  fi
  if ! [[ "$value" =~ ^[A-Za-z0-9._~-]{16,}$ ]]; then
    echo "create-roles: $name must be 16+ characters from [A-Za-z0-9._~-]" >&2
    exit 2
  fi
}
check_password CONFLUX_OWNER_PASSWORD
check_password CONFLUX_APP_PASSWORD
check_password CONFLUX_WORKER_PASSWORD

read -r -a psql_cmd <<<"${PSQL:-psql}"

# Roles and database (connected to the maintenance database).
{
  printf '\\set ON_ERROR_STOP on\n'
  printf "\\\\set owner_pw '%s'\n" "$CONFLUX_OWNER_PASSWORD"
  printf "\\\\set app_pw '%s'\n" "$CONFLUX_APP_PASSWORD"
  printf "\\\\set worker_pw '%s'\n" "$CONFLUX_WORKER_PASSWORD"
  printf "\\\\set db '%s'\n" "$database"
  cat <<'SQL'
SELECT format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS', r)
FROM unnest(ARRAY['conflux_owner', 'conflux_app', 'conflux_worker']) AS r
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) \gexec

ALTER ROLE conflux_owner PASSWORD :'owner_pw';
ALTER ROLE conflux_app PASSWORD :'app_pw';
ALTER ROLE conflux_worker PASSWORD :'worker_pw';

SELECT format('CREATE DATABASE %I OWNER conflux_owner', :'db')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db') \gexec

SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'db') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO conflux_app, conflux_worker', :'db') \gexec
SQL
} | "${psql_cmd[@]}" --no-psqlrc --quiet --set=ON_ERROR_STOP=1 --dbname=postgres

# Schema hardening inside the application database.
{
  printf '\\set ON_ERROR_STOP on\n'
  cat <<'SQL'
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SQL
} | "${psql_cmd[@]}" --no-psqlrc --quiet --set=ON_ERROR_STOP=1 --dbname="$database"

echo "create-roles: roles conflux_owner, conflux_app, conflux_worker and database $database are ready."
echo "create-roles: next, run the migrations as conflux_owner (docs/ops/production-deployment.md, step 5)."
