#!/usr/bin/env bash
set -euo pipefail

# Run the ownership E2E suite locally against a real stack:
# a disposable PostgreSQL 16 container, alembic + bootstrap_users.py --dev,
# the production SPA build served by uvicorn on 127.0.0.1:18765, Playwright.
# Everything it starts is removed on exit. Works on macOS (no `timeout`
# binary is used) and Linux.
#
# Usage (from anywhere):
#   bash e2e/ownership/run-local.sh
#
# Environment:
#   E2E_VENV        Python venv with requirements.txt and pypdf
#                   (default: /Users/evgenijpoluhin/sora_earth_ai_platform/.venv311)
#   E2E_PG_PORT     host port for PostgreSQL (default 15433)
#   E2E_CONTAINER   container name (default sora-e2e-integration)
#   E2E_CLOSED_PILOT  1 to build and test the closed-pilot banner (default 0)
#   E2E_READY_SECONDS  backend readiness bound (default 240; importing app.main
#                   loads torch, SHAP and the models)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
VENV="${E2E_VENV:-/Users/evgenijpoluhin/sora_earth_ai_platform/.venv311}"
PY="$VENV/bin/python"
CONTAINER_NAME="${E2E_CONTAINER:-sora-e2e-integration}"
PG_PORT="${E2E_PG_PORT:-15433}"
BACKEND_PORT="${E2E_BACKEND_PORT:-18765}"  # never 8000: the development stack owns that
PG_MODE="${E2E_PG_MODE:-docker}"
SERVE_ONLY="${E2E_SERVE_ONLY:-0}"
CLOSED_PILOT="${E2E_CLOSED_PILOT-0}"
SKIP_BROWSER_INSTALL="${E2E_SKIP_BROWSER_INSTALL:-0}"
PG_PASSWORD="test2026"
DATABASE_URL="postgresql://sora:${PG_PASSWORD}@127.0.0.1:${PG_PORT}/sora_earth"
READY_SECONDS="${E2E_READY_SECONDS:-240}"
# Validate before making resources. Native mode never opens a PostgreSQL TCP port.
case "$PG_MODE" in docker|native) ;; *) echo "ERROR: E2E_PG_MODE must be docker or native" >&2; exit 2 ;; esac
for flag in "$SERVE_ONLY" "$SKIP_BROWSER_INSTALL" "$CLOSED_PILOT"; do
  case "$flag" in 0|1) ;; *) echo "ERROR: flags must be 0 or 1" >&2; exit 2 ;; esac
done
for port in "$PG_PORT" "$BACKEND_PORT"; do
  if ! [[ "$port" =~ ^[0-9]{1,5}$ ]] || [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
    echo "ERROR: ports must be integers in 1..65535" >&2; exit 2
  fi
done
[ "$BACKEND_PORT" -ne 8000 ] || { echo "ERROR: port 8000 belongs to the development stack" >&2; exit 2; }
if ! [[ "$READY_SECONDS" =~ ^[0-9]{1,3}$ ]] || [ "$READY_SECONDS" -lt 1 ] || [ "$READY_SECONDS" -gt 600 ]; then
  echo "ERROR: readiness seconds must be in 1..600" >&2; exit 2
fi
LOG_DIR="$(mktemp -d /tmp/sora-e2e-ownership.XXXXXX)"
# Invalidate earlier success even if setup exits before Playwright starts.
RUN_ID="${LOG_DIR##*/}"
if [ "$SERVE_ONLY" = 0 ]; then
  (cd "$SCRIPT_DIR" && E2E_CLOSED_PILOT="$CLOSED_PILOT" SORA_E2E_RUN_ID="$RUN_ID" node --experimental-strip-types generate-report.ts --begin)
fi
UVICORN_LOG="$LOG_DIR/uvicorn.log"
UVICORN_PID=""
CREATED_CONTAINER=false
NATIVE_PG_STARTED=false
PGDATA="$LOG_DIR/pgdata"
PG_SOCKET="$LOG_DIR/socket"
# No inherited DATABASE/REDIS/cloud/API keys reach app, migration or build.
SAFE_ENV=(env -i "PATH=$PATH" "HOME=$HOME" "TMPDIR=$LOG_DIR")

[ -x "$PY" ] || { echo "ERROR: no Python at $PY (set E2E_VENV)"; exit 1; }

port_in_use() { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }

# shellcheck disable=SC2329
cleanup() {
  local original_status=$?
  local cleanup_failed=0
  trap - EXIT INT TERM
  echo "=== Cleanup ==="
  if [ -n "$UVICORN_PID" ]; then
    kill "$UVICORN_PID" 2>/dev/null || true
    wait "$UVICORN_PID" 2>/dev/null || true
    if kill -0 "$UVICORN_PID" 2>/dev/null; then cleanup_failed=1; fi
  fi
  if [ "$NATIVE_PG_STARTED" = true ]; then
    if pg_ctl -D "$PGDATA" -m fast -w stop >> "$LOG_DIR/postgres.log" 2>&1; then
      echo "Own native PostgreSQL stopped"
    else
      if pg_ctl -D "$PGDATA" status >> "$LOG_DIR/postgres.log" 2>&1; then
        cleanup_failed=1
      elif [ "$?" -ne 3 ]; then
        cleanup_failed=1
      fi
    fi
  fi
  if [ "$CREATED_CONTAINER" = true ]; then
    docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  fi
  echo "uvicorn log kept at $UVICORN_LOG"
  if [ "$cleanup_failed" -ne 0 ]; then echo "ERROR: own service cleanup not confirmed" >&2; exit 3; fi
  exit "$original_status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# A missing probe cannot establish that the port is free.
command -v lsof >/dev/null || { echo "ERROR: lsof is required to verify the backend listener" >&2; exit 2; }
# Refuse an occupied backend before starting either kind of database.
if port_in_use "$BACKEND_PORT"; then echo "ERROR: backend port $BACKEND_PORT is in use" >&2; exit 2; fi

if [ "$PG_MODE" = native ]; then
  for tool in initdb pg_ctl createdb psql; do
    command -v "$tool" >/dev/null || { echo "ERROR: native PostgreSQL tool missing: $tool" >&2; exit 2; }
  done
  for env_file in "$PROJECT_ROOT/.env" "$PROJECT_ROOT/web/.env" "$PROJECT_ROOT/web/.env.local" "$PROJECT_ROOT/web/.env.production" "$PROJECT_ROOT/web/.env.production.local"; do
    [ ! -e "$env_file" ] || { echo "ERROR: native rehearsal requires a worktree without dotenv overrides" >&2; exit 2; }
  done
  mkdir -m 700 "$PG_SOCKET"
  PG_USER="$(id -un)"
  "${SAFE_ENV[@]}" initdb -D "$PGDATA" -U "$PG_USER" --auth-local=trust --auth-host=reject --encoding=UTF8 --no-locale > "$LOG_DIR/initdb.log" 2>&1
  # pg_ctl may start postgres before reporting failure; cleanup owns this new dir.
  NATIVE_PG_STARTED=true
  "${SAFE_ENV[@]}" pg_ctl -D "$PGDATA" -l "$LOG_DIR/postgres.log" -o "-k $PG_SOCKET -p $PG_PORT -c listen_addresses=''" -w start
  "${SAFE_ENV[@]}" createdb -h "$PG_SOCKET" -p "$PG_PORT" -U "$PG_USER" sora_earth
  listening="$("${SAFE_ENV[@]}" psql -h "$PG_SOCKET" -p "$PG_PORT" -U "$PG_USER" -d sora_earth -Atc 'SHOW listen_addresses')"
  [ -z "$listening" ] || { echo "ERROR: native database must not listen on TCP" >&2; exit 1; }
  "${SAFE_ENV[@]}" psql -h "$PG_SOCKET" -p "$PG_PORT" -U "$PG_USER" -d sora_earth -Atc 'SHOW server_version' > "$LOG_DIR/postgres-version.txt"
  DATABASE_URL="$($PY -c 'import sys,urllib.parse; print("postgresql://"+urllib.parse.quote(sys.argv[1],safe="")+"@/sora_earth?host="+urllib.parse.quote(sys.argv[2],safe="")+"&port="+sys.argv[3])' "$PG_USER" "$PG_SOCKET" "$PG_PORT")"
else
  # A failed docker listing is not proof of absence.
  existing_names=$(docker ps -a --format '{{.Names}}')
  if grep -qx "$CONTAINER_NAME" <<<"$existing_names"; then
    echo "ERROR: container $CONTAINER_NAME already exists" >&2; exit 1
  fi
  if port_in_use "$PG_PORT"; then echo "ERROR: PostgreSQL port $PG_PORT is in use" >&2; exit 2; fi
  echo "=== PostgreSQL 16 ($CONTAINER_NAME on 127.0.0.1:$PG_PORT) ==="
  docker run -d --name "$CONTAINER_NAME" \
    -e POSTGRES_USER=sora -e POSTGRES_PASSWORD="$PG_PASSWORD" -e POSTGRES_DB=sora_earth \
    -p "127.0.0.1:${PG_PORT}:5432" postgres:16 >/dev/null
  CREATED_CONTAINER=true
  ready=false
  for _ in $(seq 1 60); do
    if docker exec "$CONTAINER_NAME" psql -U sora -d sora_earth -c "SELECT 1" >/dev/null 2>&1; then ready=true; break; fi
    sleep 1
  done
  [ "$ready" = true ] || { echo "PostgreSQL not ready within 60 s"; exit 1; }
  sleep 2
  docker exec "$CONTAINER_NAME" psql -U sora -d sora_earth -c "SELECT 1" >/dev/null
fi
APP_ENV=("${SAFE_ENV[@]}" "DATABASE_URL=$DATABASE_URL" "SECRET_KEY=local-test-secret" "SORA_ADMIN_TOKEN=local-test-admin"
  SORA_OFFLINE=1 SORA_ENV=development RUN_SCHEDULER=false
  "SORA_MODELS_DIR=${E2E_MODELS_DIR:-$PROJECT_ROOT/models}" "SORA_RUNTIME_DIR=$LOG_DIR/runtime")

echo "Runtime directory: $LOG_DIR"
echo "=== Migrations and development accounts ==="
cd "$PROJECT_ROOT"
"${APP_ENV[@]}" "$PY" -m alembic upgrade head > "$LOG_DIR/alembic.log" 2>&1 \
  || { tail -30 "$LOG_DIR/alembic.log"; exit 1; }
"${APP_ENV[@]}" "$PY" scripts/bootstrap_users.py --dev

echo "=== Production SPA build (VITE_API_BASE=/api/v1, mocks off) ==="
cd "$PROJECT_ROOT/web"
[ -d node_modules ] || "${SAFE_ENV[@]}" npm ci --no-audit --no-fund --engine-strict=false
# Keep the local rehearsal's bundler pools small on shared developer machines.
# Do not pass caller environment variables through the clean build environment.
BUILD_ENV=("${SAFE_ENV[@]}")
if [ "$PG_MODE" = native ]; then
  BUILD_ENV+=(RAYON_NUM_THREADS=2 TOKIO_WORKER_THREADS=2)
fi
"${BUILD_ENV[@]}" VITE_API_BASE=/api/v1 VITE_CLOSED_PILOT="$CLOSED_PILOT" npm run build > "$LOG_DIR/spa-build.log" 2>&1 \
  || { tail -30 "$LOG_DIR/spa-build.log"; exit 1; }
if grep -rqF --include='*.js' 'mockEvaluate' "$PROJECT_ROOT/app/static/spa/assets/"; then
  echo "ERROR: the SPA bundle is a mock build"; exit 1
fi

echo "=== Playwright ==="
cd "$SCRIPT_DIR"
[ -d node_modules ] || "${SAFE_ENV[@]}" npm ci --no-audit --no-fund
if [ "$SKIP_BROWSER_INSTALL" != 1 ] && [ "$SERVE_ONLY" != 1 ]; then
  if [ "$(uname -s)" = "Linux" ]; then npx playwright install chromium --with-deps; else npx playwright install chromium; fi
fi

echo "=== Backend on 127.0.0.1:$BACKEND_PORT ==="
cd "$PROJECT_ROOT"
# REDIS_URL must be unset, not empty: startup fails on an empty value.
# Local synthetic rehearsal deliberately bypasses startup jobs; no refresh/retrain.
"${APP_ENV[@]}" "$PY" -m uvicorn app.main:app --lifespan off --host 127.0.0.1 --port "$BACKEND_PORT" > "$UVICORN_LOG" 2>&1 &
UVICORN_PID=$!

BASE="http://127.0.0.1:$BACKEND_PORT"
listener_pid() {
  lsof -nP -t -a -iTCP:"$BACKEND_PORT" -sTCP:LISTEN 2>/dev/null || true
}
require_own_listener() {
  if [ "$1" != "$UVICORN_PID" ]; then
    echo "ERROR: listener does not match own backend PID" >&2
    exit 1
  fi
}
probe() {
  curl -q --noproxy '*' --max-time 2 -sf "$BASE$1"
}

ready=false
deadline=$((SECONDS + 10#$READY_SECONDS))
while [ "$SECONDS" -lt "$deadline" ]; do
  if ! kill -0 "$UVICORN_PID" 2>/dev/null; then echo "uvicorn exited"; tail -50 "$UVICORN_LOG"; exit 1; fi
  listener="$(listener_pid)"
  if [ -n "$listener" ]; then
    require_own_listener "$listener"
    if probe /health >/dev/null 2>&1; then ready=true; break; fi
  fi
  sleep 1
done
[ "$ready" = true ] || { echo "Backend not ready within ${READY_SECONDS} s"; tail -50 "$UVICORN_LOG"; exit 1; }
# A partial response may contain the root marker before curl reports an error.
for route in / /evaluate /history /login; do
  require_own_listener "$(listener_pid)"
  if ! body="$(probe "$route")" || ! grep -qi '<div id="root"' <<<"$body"; then
    echo "ERROR: $route does not serve the SPA" >&2; exit 1
  fi
done
require_own_listener "$(listener_pid)"
echo "Backend ready, SPA served; own PID $UVICORN_PID"
printf '{"backend_pid":%s,"backend_port":%s,"pg_mode":"%s","startup_jobs":false,"synthetic_only":true}\n' "$UVICORN_PID" "$BACKEND_PORT" "$PG_MODE" > "$LOG_DIR/ownership.json"
if [ "$SERVE_ONLY" = 1 ]; then
  echo "Local synthetic stand: $BASE (loopback only); Ctrl-C stops own services."
  wait "$UVICORN_PID"
  exit 0
fi

echo "=== Tests ==="
cd "$SCRIPT_DIR"
status=0
"${SAFE_ENV[@]}" BASE_URL="$BASE" E2E_PYTHON="$PY" E2E_CLOSED_PILOT="$CLOSED_PILOT" \
  SORA_E2E_RUN_ID="$RUN_ID" npx playwright test || status=$?
E2E_CLOSED_PILOT="$CLOSED_PILOT" SORA_E2E_RUN_ID="$RUN_ID" SORA_E2E_RUNNER_EXIT="$status" node --experimental-strip-types generate-report.ts
exit "$status"
