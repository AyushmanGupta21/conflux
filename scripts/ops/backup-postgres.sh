#!/usr/bin/env bash
# Logical backup of the CONFLUX database: pg_dump custom format, validated, checksummed,
# with retention. Safe for cron. Restore with scripts/ops/restore-postgres.sh.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/ops/backup-postgres.sh [--help]

Writes  $BACKUP_DIR/conflux-<database>-<UTC timestamp>.dump  (+ .sha256)
then deletes dumps older than BACKUP_RETENTION_DAYS, always keeping the newest
BACKUP_MIN_KEEP dumps.

Connection: the standard libpq environment (PGHOST, PGPORT, PGUSER, PGPASSWORD
or PGPASSFILE, PGSSLMODE). No credential is passed on a command line.

The backup role must be a superuser or have BYPASSRLS: every tenant table uses
FORCE ROW LEVEL SECURITY, and pg_dump refuses to dump tables whose rows RLS
would hide. conflux_app / conflux_worker / conflux_owner are NOT sufficient
(docs/ops/production-deployment.md, "Backups").

Required environment:
  BACKUP_DIR              existing directory for dumps (keep it off the database disk
                          and replicate it off-host)
Optional environment:
  PGDATABASE              database to dump (default: conflux)
  BACKUP_RETENTION_DAYS   delete dumps older than this many days (default: 14)
  BACKUP_MIN_KEEP         never delete below this many dumps (default: 3)
  PG_DUMP                 pg_dump command (default: pg_dump). Must be >= the server's
                          major version. For the compose stack:
                          PG_DUMP="docker compose -f infra/production/docker-compose.prod.yml exec -T postgres pg_dump -U postgres"
  PG_RESTORE              pg_restore command used to validate the archive
                          (default: pg_restore; same docker form as above)

Exit codes: 0 success, 1 backup failed, 2 usage/configuration error.
EOF
}

case "${1:-}" in
  --help|-h) usage; exit 0 ;;
  "") ;;
  *) echo "backup-postgres: unknown argument: $1" >&2; usage >&2; exit 2 ;;
esac

: "${BACKUP_DIR:?BACKUP_DIR is required (see --help)}"
database="${PGDATABASE:-conflux}"
retention_days="${BACKUP_RETENTION_DAYS:-14}"
min_keep="${BACKUP_MIN_KEEP:-3}"

[[ "$database" =~ ^[A-Za-z0-9_]+$ ]] || { echo "backup-postgres: invalid PGDATABASE" >&2; exit 2; }
[[ "$retention_days" =~ ^[0-9]+$ ]] || { echo "backup-postgres: BACKUP_RETENTION_DAYS must be a number" >&2; exit 2; }
[[ "$min_keep" =~ ^[0-9]+$ ]] || { echo "backup-postgres: BACKUP_MIN_KEEP must be a number" >&2; exit 2; }
[ -d "$BACKUP_DIR" ] && [ -w "$BACKUP_DIR" ] || { echo "backup-postgres: BACKUP_DIR is not a writable directory" >&2; exit 2; }

read -r -a pg_dump_cmd <<<"${PG_DUMP:-pg_dump}"
read -r -a pg_restore_cmd <<<"${PG_RESTORE:-pg_restore}"

umask 077
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
name="conflux-${database}-${stamp}.dump"
final="${BACKUP_DIR%/}/${name}"
partial="${final}.partial"

# One backup at a time.
lock="${BACKUP_DIR%/}/.backup-postgres.lock"
if ! mkdir "$lock" 2>/dev/null; then
  echo "backup-postgres: another backup is running (remove $lock if it is stale)" >&2
  exit 1
fi
cleanup() {
  rm -f "$partial"
  rmdir "$lock" 2>/dev/null || true
}
trap cleanup EXIT

echo "backup-postgres: dumping database '$database' -> $final"
started=$(date +%s)
# --format=custom: compressed, selective restore, parallel pg_restore. stdout keeps the
# docker-exec form working (the dump is written on this host, not inside the container).
if ! "${pg_dump_cmd[@]}" --no-password --format=custom --compress=6 --lock-wait-timeout=60000 \
  --dbname="$database" >"$partial"; then
  echo "backup-postgres: pg_dump failed. If the error mentions row-level security, the backup role needs BYPASSRLS or superuser." >&2
  exit 1
fi

# Validate: the archive must be readable and contain the migration ledger and core tables.
toc="$("${pg_restore_cmd[@]}" --list <"$partial")" || { echo "backup-postgres: archive is unreadable" >&2; exit 1; }
for table in schema_migrations users organizations projects tasks; do
  if ! grep -Eq "TABLE DATA public ${table} " <<<"$toc"; then
    echo "backup-postgres: archive has no data entry for table '$table'" >&2
    exit 1
  fi
done

size=$(wc -c <"$partial" | tr -d ' ')
mv "$partial" "$final"
(cd "$BACKUP_DIR" && sha256sum "$name" >"${name}.sha256")
echo "backup-postgres: ok ($size bytes, $(( $(date +%s) - started ))s), checksum ${final}.sha256"

# Retention: only files this script created; never below BACKUP_MIN_KEEP.
mapfile -t dumps < <(find "$BACKUP_DIR" -maxdepth 1 -type f -name "conflux-${database}-*.dump" | sort -r)
if [ "${#dumps[@]}" -gt "$min_keep" ]; then
  for old in "${dumps[@]:$min_keep}"; do
    if [ -n "$(find "$old" -mtime +"$retention_days" -print)" ]; then
      rm -f "$old" "${old}.sha256"
      echo "backup-postgres: removed expired $(basename "$old")"
    fi
  done
fi
