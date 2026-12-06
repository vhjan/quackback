#!/usr/bin/env bash
# ============================================================================
# Quackback (custom build) — one command for the self-hosted stack.
# ============================================================================
# Wraps docker compose with both files this deployment needs:
#   docker-compose.prod.yml    upstream production stack
#   docker-compose.custom.yml  builds the app from this checkout
#
# Usage: ./run.sh <command>     (./run.sh help for the list)
#
# Nothing here ever deletes data: `down` stops containers but keeps the
# database and file-storage volumes. Never run `docker compose down -v`.
# ============================================================================

set -euo pipefail

cd "$(dirname "$0")"

COMPOSE=(docker compose -f docker-compose.prod.yml -f docker-compose.custom.yml)
BACKUP_DIR=backups

usage() {
  cat <<'EOF'
Usage: ./run.sh <command>

  up        Build the app from this checkout and start the whole stack
  down      Stop the stack (data is kept)
  restart   Restart the containers without rebuilding
  logs      Follow the app logs (or: ./run.sh logs postgres)
  status    Show the containers and their state
  backup    Dump the database to backups/<date-time>.sql
  update    Back up, pull the latest commits of this branch, rebuild, start
  help      Show this help
EOF
}

require_env() {
  if [[ ! -f .env ]]; then
    echo "No .env file next to run.sh. Copy .env.prod.example to .env and fill it in." >&2
    exit 1
  fi
}

backup() {
  if [[ -z "$("${COMPOSE[@]}" ps -q postgres 2>/dev/null)" ]]; then
    echo "The database container is not running; start it with ./run.sh up first." >&2
    exit 1
  fi
  mkdir -p "$BACKUP_DIR"
  # Keep dumps out of git without touching the repo's .gitignore.
  [[ -f "$BACKUP_DIR/.gitignore" ]] || echo '*' >"$BACKUP_DIR/.gitignore"
  local file
  file="$BACKUP_DIR/$(date +%Y-%m-%d_%H%M%S).sql"
  echo "Backing up the database to $file ..."
  if ! "${COMPOSE[@]}" exec -T postgres \
    sh -c 'pg_dump -U "$POSTGRES_USER" "${POSTGRES_DB:-quackback}"' >"$file"; then
    rm -f "$file"
    echo "Backup failed." >&2
    exit 1
  fi
  if [[ ! -s "$file" ]]; then
    rm -f "$file"
    echo "Backup came out empty; nothing was saved." >&2
    exit 1
  fi
  echo "Saved $file ($(du -h "$file" | cut -f1))."
  echo "Uploaded files live in the object-storage volume and are not in this dump."
}

command="${1:-help}"
[[ $# -gt 0 ]] && shift

case "$command" in
  up)
    require_env
    "${COMPOSE[@]}" up -d --build
    echo "Started. Follow startup with: ./run.sh logs"
    ;;
  down)
    require_env
    "${COMPOSE[@]}" down
    echo "Stopped. Your data is kept."
    ;;
  restart)
    require_env
    "${COMPOSE[@]}" restart "$@"
    ;;
  logs)
    require_env
    "${COMPOSE[@]}" logs -f --tail=200 "${@:-app}"
    ;;
  status | ps)
    require_env
    "${COMPOSE[@]}" ps
    ;;
  backup)
    require_env
    backup
    ;;
  update)
    require_env
    backup
    git pull --ff-only
    "${COMPOSE[@]}" up -d --build
    echo "Updated. Follow startup with: ./run.sh logs"
    ;;
  help | -h | --help)
    usage
    ;;
  *)
    echo "Unknown command: $command" >&2
    echo >&2
    usage >&2
    exit 1
    ;;
esac
