#!/usr/bin/env bash
# Restores a backup-postgres.sh dump into a NEW database, then verifies it.
# It never overwrites an existing database: cut over by repointing the API's URLs (or by
# renaming databases during a maintenance window), see docs/ops/runbook.md "Postgres restore".
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/ops/restore-postgres.sh --file DUMP --target-db NAME [--owner ROLE] [--yes]

  --file DUMP        a conflux-*.dump written by backup-postgres.sh (its .sha256 is
                     checked when present next to it)
  --target-db NAME   database to create; must NOT exist yet (e.g. conflux_restore_20261201)
  --owner ROLE       owner of the new database (default: conflux_owner)
  --yes              do not ask for confirmation (required when stdin is not a terminal)
  --help             show this help

Connection: the standard libpq environment (PGHOST, PGPORT, PGUSER, PGPASSWORD or
PGPASSFILE, PGSSLMODE) as a superuser or a role with CREATEDB + BYPASSRLS that can
SET ROLE to the owner. The roles conflux_owner, conflux_app and conflux_worker must
already exist on the target server (scripts/ops/create-roles.sh): pg_dump does not
include roles, and the dump's GRANTs refer to them.

Optional environment:
  PSQL         psql command (default: psql)
  PG_RESTORE   pg_restore command (default: pg_restore). For the compose stack:
               PSQL="docker compose -f infra/production/docker-compose.prod.yml exec -T postgres psql -U postgres"
               PG_RESTORE="docker compose -f infra/production/docker-compose.prod.yml exec -T postgres pg_restore -U postgres"

Exit codes: 0 restored and verified, 1 restore or verification failed, 2 usage error.
EOF
}

file="" target="" owner="conflux_owner" assume_yes=0
while [ $# -gt 0 ]; do
  case "$1" in
    --file) file="${2:?--file needs a value}"; shift 2 ;;
    --target-db) target="${2:?--target-db needs a value}"; shift 2 ;;
    --owner) owner="${2:?--owner needs a value}"; shift 2 ;;
    --yes) assume_yes=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) echo "restore-postgres: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

[ -n "$file" ] && [ -n "$target" ] || { usage >&2; exit 2; }
[ -f "$file" ] || { echo "restore-postgres: no such file: $file" >&2; exit 2; }
[[ "$target" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || { echo "restore-postgres: invalid --target-db" >&2; exit 2; }
[[ "$owner" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || { echo "restore-postgres: invalid --owner" >&2; exit 2; }

read -r -a psql_cmd <<<"${PSQL:-psql}"
read -r -a pg_restore_cmd <<<"${PG_RESTORE:-pg_restore}"
psql_q() { "${psql_cmd[@]}" --no-psqlrc --no-password --quiet --tuples-only --no-align --set=ON_ERROR_STOP=1 "$@"; }

# 1. Integrity of the archive.
if [ -f "${file}.sha256" ]; then
  (cd "$(dirname "$file")" && sha256sum --check --status "$(basename "$file").sha256") \
    || { echo "restore-postgres: checksum mismatch for $file" >&2; exit 1; }
  echo "restore-postgres: checksum ok"
else
  echo "restore-postgres: warning: no ${file}.sha256, integrity not checked" >&2
fi
"${pg_restore_cmd[@]}" --list <"$file" >/dev/null || { echo "restore-postgres: archive is unreadable" >&2; exit 1; }

# 2. Preconditions on the target server.
missing="$(psql_q --dbname=postgres <<'SQL'
SELECT string_agg(r, ', ')
FROM unnest(ARRAY['conflux_owner', 'conflux_app', 'conflux_worker']) AS r
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
SQL
)"
if [ -n "$missing" ]; then
  echo "restore-postgres: missing roles on the target server: $missing (run scripts/ops/create-roles.sh first)" >&2
  exit 1
fi
exists="$(printf "SELECT 1 FROM pg_database WHERE datname = '%s';\n" "$target" | psql_q --dbname=postgres)"
if [ -n "$exists" ]; then
  echo "restore-postgres: database '$target' already exists; choose a new --target-db" >&2
  exit 1
fi

if [ "$assume_yes" -ne 1 ]; then
  if [ ! -t 0 ]; then
    echo "restore-postgres: not a terminal; pass --yes to confirm" >&2
    exit 2
  fi
  read -r -p "Create database '$target' (owner $owner) and restore $(basename "$file") into it? [y/N] " answer
  [ "$answer" = "y" ] || [ "$answer" = "Y" ] || { echo "aborted"; exit 1; }
fi

# 3. Restore into a fresh database, all-or-nothing.
printf 'CREATE DATABASE "%s" OWNER "%s";\n' "$target" "$owner" | psql_q --dbname=postgres
echo "restore-postgres: restoring into '$target'..."
if ! "${pg_restore_cmd[@]}" --no-password --exit-on-error --single-transaction --dbname="$target" <"$file"; then
  echo "restore-postgres: restore failed; nothing was committed. Database '$target' is empty;" >&2
  echo "restore-postgres: inspect, then drop it with: DROP DATABASE \"$target\";" >&2
  exit 1
fi
printf 'REVOKE ALL ON DATABASE "%s" FROM PUBLIC;\nGRANT CONNECT ON DATABASE "%s" TO conflux_app, conflux_worker;\n' "$target" "$target" \
  | psql_q --dbname=postgres

# 4. Verify.
echo "restore-postgres: verifying..."
report="$(psql_q --dbname="$target" --field-separator=' ' <<'SQL'
SELECT 'migrations', count(*)::text || ' latest=' || coalesce(max(id), '-') FROM schema_migrations
UNION ALL SELECT 'users', count(*)::text FROM users
UNION ALL SELECT 'organizations', count(*)::text FROM organizations
UNION ALL SELECT 'projects', count(*)::text FROM projects
UNION ALL SELECT 'tasks', count(*)::text FROM tasks
UNION ALL SELECT 'agent_runs', count(*)::text FROM agent_runs
UNION ALL SELECT 'outbox_unpublished', count(*)::text FROM outbox WHERE published_at IS NULL
UNION ALL SELECT 'tables_with_forced_rls', count(*)::text FROM pg_class
  WHERE relkind = 'r' AND relrowsecurity AND relforcerowsecurity
    AND relnamespace = 'public'::regnamespace
UNION ALL SELECT 'app_can_read_tasks', has_table_privilege('conflux_app', 'public.tasks', 'SELECT')::text
UNION ALL SELECT 'worker_can_update_outbox', has_table_privilege('conflux_worker', 'public.outbox', 'UPDATE')::text;
SQL
)" || { echo "restore-postgres: verification query failed" >&2; exit 1; }
echo "$report" | sed 's/^/  /'

fail=0
grep -q '^migrations 0 ' <<<"$report" && { echo "restore-postgres: schema_migrations is empty" >&2; fail=1; }
grep -q '^tables_with_forced_rls 0$' <<<"$report" && { echo "restore-postgres: no table has FORCE ROW LEVEL SECURITY" >&2; fail=1; }
grep -q '^app_can_read_tasks true$' <<<"$report" || { echo "restore-postgres: conflux_app lost its grants" >&2; fail=1; }
grep -q '^worker_can_update_outbox true$' <<<"$report" || { echo "restore-postgres: conflux_worker lost its grants" >&2; fail=1; }
[ "$fail" -eq 0 ] || exit 1

echo "restore-postgres: ok. To serve from it, point DATABASE_URL, WORKER_DATABASE_URL and"
echo "DATABASE_OWNER_URL at '$target' and restart the API (docs/ops/runbook.md)."
