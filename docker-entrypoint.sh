#!/bin/sh
set -eu

DATA_DIR="$(dirname "${DATABASE_PATH:-/app/data/life-quest.db}")"
mkdir -p "$DATA_DIR"

if [ "$(id -u)" = "0" ]; then
  chown -R node:node "$DATA_DIR"
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi

exec "$@"
