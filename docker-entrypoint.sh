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

# Serialize prisma migrate deploy + seed across concurrently starting replicas
# (D-02). A PostgreSQL *session* advisory lock is held for the whole
# migrate+seed section: whichever replica takes it first becomes the migration
# owner; the others block inside pg_advisory_lock, then run migrate deploy (a
# no-op once applied) and skip a duplicate seed. Lock key (45056, 0) is
# deliberately OUTSIDE the platform's own advisory-lock namespaces (45057..45099
# in src/lib/concurrency/advisory-lock.ts), so an entrypoint lock can never
# collide with an in-app lock. A session lock ends with its connection, so a
# crashing container can never leave it held behind.
MIGRATION_LOCK_KEY1=45056
MIGRATION_LOCK_KEY2=0
MIGRATION_LOCK_READY_TIMEOUT=120
# The lock holder below is a child node process: export the keys so its
# process.env carries them.
export MIGRATION_LOCK_KEY1 MIGRATION_LOCK_KEY2

lock_dir=""
lock_holder=""

cleanup_lock_dir() {
  [ -z "${lock_dir}" ] || rm -rf "${lock_dir}" 2>/dev/null || true
}

# The lock holder uses the already-installed `pg` package. It connects, takes
# pg_advisory_lock, writes "READY" to stdout (redirected to the ready file),
# then holds the session until SIGTERM, which closes the client and ends the
# session (releasing the lock).
acquire_migration_lock() {
  # The background shell must become the lock owner. Killing a wrapper shell
  # can leave its Node child holding the PostgreSQL lock for the container's lifetime.
  exec node -e '
    const { Client } = require("pg");
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    const die = (message) => { console.error("entrypoint migration lock: " + message); process.exit(1); };
    client.on("error", (error) => die(error.message));
    const release = () => {
      const fallback = setTimeout(() => process.exit(0), 2000);
      fallback.unref();
      client.end().catch(() => undefined).finally(() => process.exit(0));
    };
    client.connect()
      .then(() => client.query("SELECT pg_advisory_lock($1, $2)", [Number(process.env.MIGRATION_LOCK_KEY1), Number(process.env.MIGRATION_LOCK_KEY2)]))
      .then(() => { process.stdout.write("READY\n"); })
      .catch((error) => die(error.message));
    process.on("SIGTERM", release);
    process.on("SIGINT", release);
  '
}

start_migration_lock() {
  lock_dir="$(mktemp -d)"
  ready="${lock_dir}/ready"
  acquire_migration_lock >"${ready}" 2>"${lock_dir}/err" &
  lock_holder=$!
  # Wait for READY, but never indefinitely: a database the healthcheck called
  # healthy can still refuse a fresh connection. Fail fast instead of racing.
  lock_wait="${MIGRATION_LOCK_READY_TIMEOUT}"
  while [ ! -s "${ready}" ]; do
    if ! kill -0 "${lock_holder}" 2>/dev/null; then
      cat "${lock_dir}/err" >&2 || true
      cleanup_lock_dir
      return 1
    fi
    if [ "${lock_wait}" -le 0 ]; then
      echo "entrypoint migration lock: timed out after ${MIGRATION_LOCK_READY_TIMEOUT}s" >&2
      release_migration_lock
      return 1
    fi
    sleep 1
    lock_wait=$((lock_wait - 1))
  done
  return 0
}

release_migration_lock() {
  # SIGTERM makes the holder close its pg session, ending the lock.
  [ -n "${lock_holder}" ] && kill "${lock_holder}" 2>/dev/null || true
  [ -n "${lock_holder}" ] && wait "${lock_holder}" 2>/dev/null || true
  lock_holder=""
  cleanup_lock_dir
}

# What `prisma migrate deploy` is about to find: "fresh" (no migration has ever
# been applied: nothing to protect), "current" (nothing to apply) or "pending".
# Read from the same ledger Prisma uses, in the schema DATABASE_URL names.
migration_state() {
  node -e '
    const fs = require("node:fs");
    const { Client } = require("pg");
    const url = process.env.DATABASE_URL;
    let schema = "public";
    try { schema = new URL(url).searchParams.get("schema") || "public"; } catch { /* a socket-style URL: the default schema */ }
    const shipped = fs.readdirSync("prisma/migrations", { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync("prisma/migrations/" + entry.name + "/migration.sql"))
      .map((entry) => entry.name);
    const ledger = "\"" + schema.replace(/"/g, "\"\"") + "\"._prisma_migrations";
    const client = new Client({ connectionString: url });
    (async () => {
      await client.connect();
      const present = (await client.query("SELECT to_regclass($1) IS NOT NULL AS present", [ledger])).rows[0].present;
      if (!present) return "fresh";
      const rows = (await client.query("SELECT migration_name FROM " + ledger + " WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL")).rows;
      if (rows.length === 0) return "fresh";
      const applied = new Set(rows.map((row) => row.migration_name));
      return shipped.some((name) => !applied.has(name)) ? "pending" : "current";
    })()
      .then((state) => { process.stdout.write(state); })
      .catch((error) => { console.error("entrypoint migration state: " + error.message); process.exitCode = 1; })
      .finally(() => client.end().catch(() => undefined));
  '
}

# A migration rewrites the schema in place and nothing here can reverse it: a
# release that turns out bad is rolled back by starting the old image, which
# then meets a database it does not know. So before pending migrations are
# applied to a database that already holds data, a dump of it as it is goes to
# BACKUP_DIR as pre-migrate-<UTC timestamp>.sql.gz (restore: scripts/restore-db.sh).
#
# If the dump cannot be written, the migrations are not applied and the
# container does not start: a start that silently skipped the snapshot would
# look exactly like one that took it. SKIP_PRE_MIGRATE_BACKUP=true opts out,
# for example when the database volume was just snapshotted, or when the server
# is newer than the bundled pg_dump. The newest PRE_MIGRATE_BACKUP_KEEP
# (default 5) snapshots are kept.
pre_migrate_backup() {
  if [ "${SKIP_PRE_MIGRATE_BACKUP:-false}" = "true" ]; then
    echo "entrypoint: SKIP_PRE_MIGRATE_BACKUP=true, applying migrations without a pre-migration snapshot" >&2
    return 0
  fi
  state="$(migration_state)" || { echo "entrypoint: cannot read the migration ledger; migrations were not applied" >&2; return 1; }
  [ "${state}" = "pending" ] || return 0
  backup_dir="${BACKUP_DIR:-/app/backups}"
  snapshot="${backup_dir}/pre-migrate-$(date -u +%Y%m%dT%H%M%SZ).sql.gz"
  echo "entrypoint: pending migrations; writing a database snapshot to ${snapshot} first"
  node scripts/backup.mjs "${snapshot}" || {
    echo "entrypoint: the pre-migration snapshot failed, so the migrations were NOT applied." >&2
    echo "entrypoint: fix the backup (free space in ${backup_dir}, pg_dump matching the server), or start once with SKIP_PRE_MIGRATE_BACKUP=true to migrate without it." >&2
    return 1
  }
  keep="${PRE_MIGRATE_BACKUP_KEEP:-5}"
  case "${keep}" in ''|*[!0-9]*) keep=5 ;; esac
  [ "${keep}" -ge 1 ] || keep=1
  # shellcheck disable=SC2012 # names are generated above: no whitespace or newlines
  ls -1t "${backup_dir}"/pre-migrate-*.sql.gz 2>/dev/null | tail -n +"$((keep + 1))" | while IFS= read -r old; do
    rm -f -- "${old}"
  done
  return 0
}

run_startup_migrations() {
  trap 'release_migration_lock; exit 143' INT TERM
  start_migration_lock || { trap - INT TERM; return 1; }
  if [ "${RUN_MIGRATIONS_ON_START:-true}" = "true" ]; then
    # Under the migration lock: only the replica that will apply them snapshots.
    if ! pre_migrate_backup; then
      trap - INT TERM
      release_migration_lock
      return 1
    fi
    ./node_modules/.bin/prisma migrate deploy || { echo "entrypoint: prisma migrate deploy failed" >&2; trap - INT TERM; release_migration_lock; return 1; }
  fi
  if [ "${SEED_ON_START:-true}" = "true" ]; then
    node dist/seed.js || { echo "entrypoint: seed failed" >&2; trap - INT TERM; release_migration_lock; return 1; }
  fi
  release_migration_lock
  trap - INT TERM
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
