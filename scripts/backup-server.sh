#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

CONTAINER_NAME="${LIFE_QUEST_CONTAINER:-life-quest}"
DB_PATH="${LIFE_QUEST_DB_PATH:-/app/data/life-quest.db}"
UPLOADS_PATH="${LIFE_QUEST_UPLOADS_PATH:-/app/data/uploads}"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
ENV_PATH="${LIFE_QUEST_ENV_PATH:-$PROJECT_ROOT/.env}"
BACKUP_ROOT="${LIFE_QUEST_BACKUP_ROOT:-$PROJECT_ROOT/backups}"
KEEP="${KEEP:-14}"
SNAPSHOT_PREFIX="life-quest-"

mkdir -m 700 -p "$BACKUP_ROOT"
BACKUP_ROOT="$(cd -- "$BACKUP_ROOT" && pwd)"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
SNAPSHOT_DIR="$BACKUP_ROOT/$SNAPSHOT_PREFIX$TIMESTAMP"
BACKUP_NAME="life-quest-$TIMESTAMP.sqlite"
SNAPSHOT_COMPLETE=0

cleanup() {
  docker exec "$CONTAINER_NAME" rm -f "/tmp/$BACKUP_NAME" >/dev/null 2>&1 || true
  if (( SNAPSHOT_COMPLETE == 0 )) && [[ -n "${SNAPSHOT_DIR:-}" && -d "$SNAPSHOT_DIR" ]]; then
    rm -rf -- "$SNAPSHOT_DIR"
  fi
}
trap cleanup EXIT

mkdir -m 700 -p "$SNAPSHOT_DIR"

# Safe online SQLite backup inside container using better-sqlite3's .backup() API (WAL-safe)
docker exec \
  -e LIFEQUEST_DB_PATH="$DB_PATH" \
  -e LIFEQUEST_BACKUP_PATH="/tmp/$BACKUP_NAME" \
  "$CONTAINER_NAME" \
  node -e 'const Database=require("better-sqlite3"); const db=new Database(process.env.LIFEQUEST_DB_PATH,{readonly:true}); db.backup(process.env.LIFEQUEST_BACKUP_PATH).then(()=>{db.close();}).catch((error)=>{try{db.close();}catch{} console.error(error.message); process.exit(1);});'

# Verify integrity inside container on the backup copy before copying out
docker exec \
  -e LIFEQUEST_BACKUP_PATH="/tmp/$BACKUP_NAME" \
  "$CONTAINER_NAME" \
  node -e 'const Database=require("better-sqlite3"); const db=new Database(process.env.LIFEQUEST_BACKUP_PATH,{readonly:true}); const result=db.pragma("integrity_check",{simple:true}); db.close(); if(result!=="ok"){console.error("integrity_check failed: "+result); process.exit(1);}'

docker cp "$CONTAINER_NAME:/tmp/$BACKUP_NAME" "$SNAPSHOT_DIR/db.sqlite"
chmod 600 "$SNAPSHOT_DIR/db.sqlite"

if docker exec "$CONTAINER_NAME" test -d "$UPLOADS_PATH"; then
  docker cp "$CONTAINER_NAME:$UPLOADS_PATH" "$SNAPSHOT_DIR/uploads"
  find "$SNAPSHOT_DIR/uploads" -type d -exec chmod 700 {} +
  find "$SNAPSHOT_DIR/uploads" -type f -exec chmod 600 {} +
fi
if [[ -f "$ENV_PATH" ]]; then
  cp -p "$ENV_PATH" "$SNAPSHOT_DIR/env"
  chmod 600 "$SNAPSHOT_DIR/env"
fi

(
  cd "$SNAPSHOT_DIR"
  find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS
  chmod 600 SHA256SUMS
)

SNAPSHOT_COMPLETE=1

mapfile -d '' -t snapshots < <(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -name "$SNAPSHOT_PREFIX*" -print0 | sort -z)
if (( ${#snapshots[@]} > KEEP )); then
  remove_count=$((${#snapshots[@]} - KEEP))
  for snapshot in "${snapshots[@]:0:remove_count}"; do
    rm -rf -- "$snapshot"
  done
fi

printf 'backup complete: %s\n' "$SNAPSHOT_DIR"
