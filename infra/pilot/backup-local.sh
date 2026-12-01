#!/usr/bin/env bash
# Only the separately deployed synthetic pilot, never the production DB.
set -euo pipefail
identity="$(docker inspect --type container --format '{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{.State.Running}}' sora-pilot-20261201-pilot-pg-1)"
if [ "$identity" != 'sora-pilot-20261201|pilot-pg|true' ]; then
    echo 'pilot backup: database container ownership/state mismatch' >&2
    exit 1
fi
export PROJECT_DIR=/opt/sora-pilot-20261201
export COMPOSE_FILE="$PROJECT_DIR/compose.yml"
export COMPOSE_PROJECT=sora-pilot-20261201
export COMPOSE_ENV_FILE="$PROJECT_DIR/private/runtime.env"
export DB_SERVICE=pilot-pg DB_NAME=sora_pilot DB_USER=pilot
export BACKUP_DIR="$PROJECT_DIR/private/daily-backups"
export LOCK_FILE=/run/sora-pilot-backup/daily.lock
export KEEP_DAYS=7 READY_TIMEOUT=30
exec bash "$PROJECT_DIR/scripts/backup_local_daily.sh"
