#!/usr/bin/env sh
#
# Load 20261120-initial-dataload.csv into the na-econo PostgreSQL database.
#
# Usage:
#   sh scripts/load_initial_data.sh            # resume from migration.md
#   sh scripts/load_initial_data.sh --status   # show progress only
#   sh scripts/load_initial_data.sh --restart  # truncate and reload everything
#
# Credentials are read from infra/compose.yml (PG* environment variables win).
# Progress, checkpoints and parse notes are written to migration.md.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
CSV="$ROOT/20261120-initial-dataload.csv"
COMPOSE="$ROOT/infra/compose.yml"
STATE="$ROOT/migration.md"
LOADER="$ROOT/scripts/load_initial_data.cjs"
TOOLS="$ROOT/.migration-tools"

usage() {
  cat <<'EOF'
Usage: sh scripts/load_initial_data.sh [--status|--restart|--help]

  (no args)  resume an interrupted load, or no-op if already completed
  --status   print progress recorded in migration.md
  --restart  truncate the target tables and load from scratch
EOF
}

MODE=resume
case "${1:-}" in
  --restart) MODE=restart ;;
  --status) MODE=status ;;
  -h|--help) usage; exit 0 ;;
  '') ;;
  *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
esac

[ -f "$CSV" ] || { echo "CSV not found: $CSV" >&2; exit 1; }
[ -f "$COMPOSE" ] || { echo "Compose file not found: $COMPOSE" >&2; exit 1; }
[ -f "$LOADER" ] || { echo "Loader not found: $LOADER" >&2; exit 1; }

compose_value() {
  awk -v key="$1" '
    $0 ~ "^[[:space:]]*" key ":" {
      sub(/^[^:]*:[[:space:]]*/, "")
      gsub(/^[" ]|["]$/, "")
      print
      exit
    }' "$COMPOSE"
}

DB_USER=$(compose_value POSTGRES_USER)
DB_PASS=$(compose_value POSTGRES_PASSWORD)
DB_NAME=$(compose_value POSTGRES_DB)
PORT_MAPPING=$(awk '/^[[:space:]]*-[[:space:]]*"?[0-9]+:[0-9]+"?/ { print; exit }' "$COMPOSE")
DB_PORT=$(printf '%s' "$PORT_MAPPING" | tr -cd '0-9:' | cut -d: -f1)

[ -n "$DB_USER" ] && [ -n "$DB_PASS" ] && [ -n "$DB_NAME" ] && [ -n "$DB_PORT" ] || {
  echo "Could not read DB credentials from $COMPOSE" >&2; exit 1;
}

export PGHOST=${PGHOST:-127.0.0.1}
export PGPORT=${PGPORT:-$DB_PORT}
export PGUSER=${PGUSER:-$DB_USER}
export PGPASSWORD=${PGPASSWORD:-$DB_PASS}
export PGDATABASE=${PGDATABASE:-$DB_NAME}

if [ "$MODE" != "status" ]; then
  if ! NODE_PATH="$TOOLS/node_modules" node -e "require.resolve('pg')" >/dev/null 2>&1; then
    echo "Installing local pg client into $TOOLS ..."
    mkdir -p "$TOOLS"
    printf '{"private":true}\n' > "$TOOLS/package.json"
    npm install --prefix "$TOOLS" --no-audit --no-fund --loglevel=error pg@^8 >/dev/null
  fi
  export NODE_PATH="$TOOLS/node_modules"
fi

exec node "$LOADER" --csv "$CSV" --state "$STATE" --mode "$MODE"
