#!/bin/sh
set -eu

# Construct DATABASE_URL with percent-encoded credentials when Compose supplies raw
# POSTGRES_* fields and DATABASE_URL is unset or still the shipped placeholder, so
# passwords containing /, #, %, @, or : work cleanly without clobbering custom URLs.
if [ "${VCH_COMPOSE_BUILD_DATABASE_URL:-0}" = "1" ] && [ -n "${POSTGRES_PASSWORD:-}" ] && { [ -z "${DATABASE_URL:-}" ] || [ "${DATABASE_URL}" = "postgresql://vcontrolhub@postgres:5432/vcontrolhub" ]; }; then
  DATABASE_URL="$(node -e 'const e=process.env;process.stdout.write("postgresql://"+encodeURIComponent(e.POSTGRES_USER||"vcontrolhub")+":"+encodeURIComponent(e.POSTGRES_PASSWORD||"")+"@"+(e.POSTGRES_HOST||"postgres")+":"+(e.POSTGRES_PORT||"5432")+"/"+encodeURIComponent(e.POSTGRES_DB||"vcontrolhub"))')"
  export DATABASE_URL
fi

# One-off commands (e.g. `docker compose run --rm app node scripts/backup.mjs`)
# receive the constructed DATABASE_URL without running migrations or starting services.
if [ "$#" -gt 0 ]; then
  exec "$@"
fi

# Recovery and service containers share the backup volume, even when their PIDs are unrelated.
# Keep a shared lock until the services stop. A one-off restore above takes it exclusively.
if [ -n "${VCH_RESTORE_LOCK_DIR:-}" ]; then
  exec 8>>"$VCH_RESTORE_LOCK_DIR/.restore.flock"
  if ! flock -sn 8; then
    echo "entrypoint: cannot take the shared lock during an offline restore" >&2
    exit 75
  fi
  if [ -e "$VCH_RESTORE_LOCK_DIR/.restore-files.jsonl" ]; then
    echo "entrypoint: finish the interrupted offline restore before starting services" >&2
    exit 75
  fi
fi

# Start-time database work goes through the same release migration as the
# native installers (scripts/release-migrate.mjs), so a container reaches the
# same data state as an upgraded host. Under a bounded PostgreSQL advisory lock
# (VCH_MIGRATION_LOCK_TIMEOUT_MS, default 30s) it serializes concurrently
# starting replicas, applies only reviewed migrations, dumps a populated
# database to BACKUP_DIR as pre-migrate-<UTC timestamp>.sql.gz before changing
# it (SKIP_PRE_MIGRATE_BACKUP, PRE_MIGRATE_BACKUP_KEEP), seals stored secrets an
# older release left in another form and runs the seed. Any failure stops the
# start: a partially migrated replica must not serve traffic.
run_startup_migrations() {
  if [ "${RUN_MIGRATIONS_ON_START:-true}" = "true" ]; then
    set -- --pre-migrate-backup
  else
    set -- --skip-migrate
  fi
  if [ "${SEED_ON_START:-true}" = "true" ]; then
    set -- "$@" --seed
  fi
  # A stop that arrives during the release migration ends the start once the
  # migration finishes, instead of starting services that are about to stop.
  stop_requested=false
  trap 'stop_requested=true' INT TERM
  if ! node scripts/release-migrate.mjs "$@"; then
    trap - INT TERM
    echo "entrypoint: release migration failed; the container does not start" >&2
    return 1
  fi
  trap - INT TERM
  if [ "${stop_requested}" = true ]; then
    exit 143
  fi
}

# With RUN_MIGRATIONS_ON_START=false and SEED_ON_START=false this block is
# skipped entirely, so multi-replica deployments can pin one migration owner.
if [ "${RUN_MIGRATIONS_ON_START:-true}" = "true" ] || [ "${SEED_ON_START:-true}" = "true" ]; then
  run_startup_migrations
fi

# Remember an orchestrator stop even if it arrives while a child is starting.
stopping=false
trap 'stopping=true' INT TERM

# Workers belong to one explicit process, independent of the web lifecycle.
export VCONTROLHUB_WORKERS_DISABLED=true
VCONTROLHUB_WORKERS_DISABLED=false node dist/worker.js &
worker_pid=$!

node dist/ssh-ws-proxy.js &
ssh_ws_pid=$!

node dist/server.js &
app_pid=$!

status=0
while [ "$stopping" = false ]; do
  for pid in "$app_pid" "$ssh_ws_pid" "$worker_pid"; do
    if ! kill -0 "$pid" 2>/dev/null; then
      wait "$pid" || status=$?
      # A worker that exits by itself leaves the deployment without a job runner.
      if [ "$pid" = "$worker_pid" ] && [ "$status" -eq 0 ]; then status=1; fi
      break 2
    fi
  done
  sleep 1
done

# Allow every service to drain, including when a sibling exits unexpectedly.
# Finish inside Compose's 25s stop_grace_period even if one of them hangs.
trap '' INT TERM
kill -TERM "$app_pid" "$ssh_ws_pid" "$worker_pid" 2>/dev/null || true
remaining=20
while [ "$remaining" -gt 0 ]; do
  if ! kill -0 "$app_pid" 2>/dev/null && ! kill -0 "$ssh_ws_pid" 2>/dev/null && ! kill -0 "$worker_pid" 2>/dev/null; then
    break
  fi
  sleep 1
  remaining=$((remaining - 1))
done
if [ "$remaining" -eq 0 ]; then
  kill -KILL "$app_pid" "$ssh_ws_pid" "$worker_pid" 2>/dev/null || true
fi
wait
exit "$status"
