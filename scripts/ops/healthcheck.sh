#!/usr/bin/env bash
# Checks a CONFLUX API instance using the routes it actually serves:
#   GET /healthz   liveness: {"status":"ok","version":...}            (apps/api/src/routes/health.ts:32)
#   GET /readyz    readiness: 200 {"status":"ready"} or 503 with per-dependency
#                  "ok"/"down" for postgres, redis, nats              (health.ts:34-41, server.ts:89-98)
#   /realtime      optional: WebSocket upgrade answers 101            (realtime/realtimeServer.ts:178-196)
# and optionally the NATS monitoring endpoint (/healthz?js-enabled-only=true).
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/ops/healthcheck.sh [--url BASE] [--no-ready] [--websocket]
                                  [--nats-monitor URL] [--timeout SECONDS] [--help]

  --url BASE           API base URL (default: $CONFLUX_API_URL or http://127.0.0.1:4000).
                       /readyz is blocked at the public edge (infra/production/Caddyfile),
                       so run readiness checks against the instance directly.
  --no-ready           skip /readyz (e.g. against the public https URL)
  --websocket          also check that /realtime upgrades (HTTP 101); proves the load
                       balancer/proxy passes WebSockets
  --nats-monitor URL   NATS monitoring base, e.g. http://127.0.0.1:8222
  --timeout SECONDS    per-request timeout (default: 5)

Exit codes: 0 healthy, 1 a check failed, 2 usage error. Needs curl.
Prints one line per check; suitable for cron/uptime monitors.
EOF
}

base="${CONFLUX_API_URL:-http://127.0.0.1:4000}"
check_ready=1 check_ws=0 nats_monitor="" timeout=5
while [ $# -gt 0 ]; do
  case "$1" in
    --url) base="${2:?--url needs a value}"; shift 2 ;;
    --no-ready) check_ready=0; shift ;;
    --websocket) check_ws=1; shift ;;
    --nats-monitor) nats_monitor="${2:?--nats-monitor needs a value}"; shift 2 ;;
    --timeout) timeout="${2:?--timeout needs a value}"; shift 2 ;;
    --help|-h) usage; exit 0 ;;
    *) echo "healthcheck: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done
[[ "$timeout" =~ ^[0-9]+$ ]] || { echo "healthcheck: --timeout must be a number" >&2; exit 2; }
command -v curl >/dev/null || { echo "healthcheck: curl is required" >&2; exit 2; }
base="${base%/}"

failed=0
body_file="$(mktemp)"
trap 'rm -f "$body_file"' EXIT

# get PATH -> sets $status and writes the body to $body_file
get() {
  status="$(curl -sS -o "$body_file" -w '%{http_code}' --max-time "$timeout" "$1" 2>/dev/null)" || status="000"
}

# 1. Liveness
get "$base/healthz"
if [ "$status" = "200" ] && grep -q '"status":"ok"' "$body_file"; then
  version="$(sed -n 's/.*"version":"\([^"]*\)".*/\1/p' "$body_file")"
  echo "OK   healthz (version ${version:-unknown})"
else
  echo "FAIL healthz (HTTP $status)"
  failed=1
fi

# 2. Readiness (dependency checks, each bounded to 2 s by the API)
if [ "$check_ready" -eq 1 ]; then
  get "$base/readyz"
  checks="$(sed -n 's/.*"checks":{\([^}]*\)}.*/\1/p' "$body_file" | tr -d '"' | tr ',' ' ')"
  if [ "$status" = "200" ]; then
    echo "OK   readyz ($checks)"
  else
    echo "FAIL readyz (HTTP $status${checks:+; $checks})"
    failed=1
  fi
fi

# 3. WebSocket upgrade. The server waits for a `hello` frame after 101, so curl times out
#    by design; only the status line matters.
if [ "$check_ws" -eq 1 ]; then
  headers_file="$(mktemp)"
  key="$(head -c 16 /dev/urandom | base64)"
  curl -sS --http1.1 -o /dev/null -D "$headers_file" --max-time 3 \
    -H "Connection: Upgrade" -H "Upgrade: websocket" \
    -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: $key" \
    "$base/realtime" 2>/dev/null || true
  ws_status="$(head -n 1 "$headers_file" | awk '{print $2}')"
  rm -f "$headers_file"
  if [ "$ws_status" = "101" ]; then
    echo "OK   realtime websocket upgrade (101)"
  else
    echo "FAIL realtime websocket upgrade (got '${ws_status:-no response}', want 101)"
    failed=1
  fi
fi

# 4. NATS with JetStream enabled
if [ -n "$nats_monitor" ]; then
  get "${nats_monitor%/}/healthz?js-enabled-only=true"
  if [ "$status" = "200" ]; then
    echo "OK   nats jetstream"
  else
    echo "FAIL nats jetstream (HTTP $status)"
    failed=1
  fi
fi

exit "$failed"
