#!/usr/bin/env node
// node scripts/release-migrate.mjs [--seed] [--pre-migrate-backup [--backup-dir <dir>] [--snapshot-record <file>]]
//   [--allow-unreviewed] [--strict-backfill] [--skip-migrate]
//
// The one release migration that the Docker entrypoint, deploy/install.sh,
// deploy/upgrade.sh, deploy.sh, deploy/windows/publish-release.ps1, the
// portable deployment package and scripts/restore.mjs run, so every
// installation reaches the same data state. Under a bounded PostgreSQL session
// advisory lock it reviews the pending migrations
// (deploy/check-upgrade-migrations.mjs), optionally snapshots a database that
// already holds data, applies the migrations and optionally runs the seed.
// After releasing that lock it runs the job detail backfill, which takes its
// own. Every step is idempotent: rerunning after a failure resumes the release.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { config as dotenv } from "dotenv";
import pg from "pg";
import { checkPending } from "../deploy/check-upgrade-migrations.mjs";
import { applicationSchema, resolveComposeDatabaseUrl } from "./lib/backup-common.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Outside the platform's namespaces (45057..45099, src/lib/concurrency/advisory-lock.ts).
// Older entrypoints held the same key, so replicas of both releases serialize.
export const MIGRATION_LOCK_KEY = Object.freeze([45056, 0]);
export const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
const MAX_LOCK_TIMEOUT_MS = 3_600_000;

const log = message => console.log(`[release-migrate] ${message}`);
const warn = message => console.warn(`[release-migrate] ${message}`);

const flags = {
  seed: "seed",
  "pre-migrate-backup": "preMigrateBackup",
  "skip-migrate": "skipMigrate",
  "allow-unreviewed": "allowUnreviewed",
  "strict-backfill": "strictBackfill",
};

// Where the snapshot goes (BACKUP_DIR, else the release's backups directory), and a
// file to name it in for an installer that rolls its release back.
const snapshotPaths = { "backup-dir": "backupDir", "snapshot-record": "snapshotRecord" };

export function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      // compat(remove by 2027-06-30): older installed deploy/package.sh passes --cost-ledger when invoking candidate release-migrate.mjs
      "cost-ledger": { type: "boolean" },
      ...Object.fromEntries(Object.keys(flags).map(flag => [flag, { type: "boolean", default: false }])),
      ...Object.fromEntries(Object.keys(snapshotPaths).map(flag => [flag, { type: "string" }])),
    },
  });
  const options = Object.fromEntries([...Object.entries(flags), ...Object.entries(snapshotPaths)].map(([flag, name]) => [name, values[flag]]));
  if ((options.backupDir !== undefined || options.snapshotRecord !== undefined) && !options.preMigrateBackup) {
    throw new Error("--backup-dir and --snapshot-record describe the --pre-migrate-backup snapshot; add --pre-migrate-backup");
  }
  if (options.skipMigrate) {
    if (!options.seed) throw new Error("--skip-migrate only runs the seed; add --seed");
    if (options.preMigrateBackup || options.allowUnreviewed || options.strictBackfill) {
      throw new Error("--skip-migrate cannot be combined with migration options");
    }
  }
  return options;
}

export function lockTimeout(env) {
  const raw = env.VCH_MIGRATION_LOCK_TIMEOUT_MS?.trim();
  const value = raw ? Number(raw) : DEFAULT_LOCK_TIMEOUT_MS;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_LOCK_TIMEOUT_MS) {
    throw new Error(`VCH_MIGRATION_LOCK_TIMEOUT_MS must be an integer between 1 and ${MAX_LOCK_TIMEOUT_MS}`);
  }
  return value;
}

/**
 * A session lock ends with its connection, so a crashed run never leaves it held.
 * Poll instead of blocking: a replica that cannot get the lock in time fails
 * its start rather than waiting indefinitely behind a long migration.
 * @param {{ query(request: unknown): Promise<{ rows: Array<Record<string, unknown>> }> }} client
 * @param {number} timeoutMs
 * @param {{ now(): number, sleep(ms: number): Promise<unknown> }} [clock]
 */
export async function acquireMigrationLock(client, timeoutMs, clock = { now: () => performance.now(), sleep }) {
  const deadline = clock.now() + timeoutMs;
  for (;;) {
    const { rows } = await client.query({
      text: "SELECT pg_catalog.pg_try_advisory_lock($1::int4, $2::int4) AS acquired",
      values: [...MIGRATION_LOCK_KEY],
      query_timeout: Math.max(1, Math.ceil(deadline - clock.now())),
    });
    if (rows[0]?.acquired === true) return;
    const remaining = deadline - clock.now();
    if (remaining <= 0) {
      throw new Error(`another release migration held the lock for ${timeoutMs} ms; raise VCH_MIGRATION_LOCK_TIMEOUT_MS or retry`);
    }
    await clock.sleep(Math.min(500, Math.ceil(remaining)));
  }
}

export function shippedMigrations(root) {
  const dir = path.join(root, "prisma", "migrations");
  return readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(path.join(dir, entry.name, "migration.sql")))
    .map(entry => entry.name);
}

// "fresh": no migration was ever applied, so there is nothing to protect.
// "current": nothing to apply. "pending": a populated database will change.
export async function migrationState(client, schema, shipped) {
  const ledger = `"${schema.replaceAll('"', '""')}"._prisma_migrations`;
  const { rows: [table] } = await client.query("SELECT to_regclass($1) IS NOT NULL AS present", [ledger]);
  if (!table?.present) return "fresh";
  const { rows } = await client.query(`SELECT migration_name FROM ${ledger} WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`);
  if (rows.length === 0) return "fresh";
  const applied = new Set(rows.map(row => row.migration_name));
  return shipped.some(name => !applied.has(name)) ? "pending" : "current";
}

export function snapshotName(date) {
  const stamp = date.toISOString().replace(/\.\d{3}Z$/, "Z").replaceAll("-", "").replaceAll(":", "");
  return `pre-migrate-${stamp}.sql.gz`;
}

// Upgrades by deploy/upgrade.sh dumped the database as pre-upgrade-<stamp>.sql.gz
// before they took this snapshot instead, and nothing ever removed those dumps.
const SNAPSHOT_NAME = /^pre-(?:migrate|upgrade)-(\d{8}T\d{6}Z)\.sql\.gz$/;

// Keep the newest snapshots by the UTC timestamp in their names, both prefixes
// together. A setting that is not a number means the default; never keep fewer
// than one. Scheduled backups in the same directory have their own retention.
export function snapshotsToPrune(names, keepSetting) {
  const keep = Math.max(1, /^\d+$/.test(keepSetting ?? "") ? Number(keepSetting) : 5);
  return names.map(name => ({ name, stamp: SNAPSHOT_NAME.exec(name)?.[1] })).filter(snapshot => snapshot.stamp)
    .sort((a, b) => b.stamp.localeCompare(a.stamp) || b.name.localeCompare(a.name)).slice(keep).map(snapshot => snapshot.name);
}

// A migration rewrites the schema in place and only an older release can be
// started again. Dump a populated database before applying anything to it;
// when the dump fails, nothing is applied.
async function snapshotBeforeMigrating({ client, root, env, run, now, backupDir, snapshotRecord }) {
  if (env.SKIP_PRE_MIGRATE_BACKUP === "true") {
    warn("SKIP_PRE_MIGRATE_BACKUP=true, applying migrations without a pre-migration snapshot");
    return;
  }
  if (await migrationState(client, applicationSchema(env), shippedMigrations(root)) !== "pending") return;
  const dir = backupDir || env.BACKUP_DIR || path.join(root, "backups");
  const file = path.join(dir, snapshotName(now()));
  log(`pending migrations; writing a database snapshot to ${file} first`);
  try {
    await run("pre-migration snapshot", [path.join(root, "scripts", "backup.mjs"), file]);
  } catch (error) {
    throw new Error(`${error.message}, so no migration was applied. Free space in ${dir} or use a pg_dump that matches the server, ` +
      "or rerun once with SKIP_PRE_MIGRATE_BACKUP=true to migrate without it", { cause: error });
  }
  // An installer that rolls its release back names the snapshot the database can be restored from.
  if (snapshotRecord) writeFileSync(snapshotRecord, `${file}\n`);
  for (const name of snapshotsToPrune(readdirSync(dir), env.PRE_MIGRATE_BACKUP_KEEP)) {
    try {
      rmSync(path.join(dir, name), { force: true });
    } catch (error) {
      warn(`kept older snapshot ${name}: ${error.message}`);
    }
  }
}

/**
 * Built runtimes ship dist/*.js; a source tree runs the TypeScript entry point.
 * @param {string} root
 * @param {string} built
 * @param {string} source
 * @param {(path: string) => boolean} [exists]
 */
export function entryPoint(root, built, source, exists = existsSync) {
  if (exists(path.join(root, built))) return [path.join(root, built)];
  if (exists(path.join(root, source))) return ["--import", "tsx", path.join(root, source)];
  throw new Error(`this release has neither ${built} nor ${source}`);
}

function prismaCli(root, exists) {
  const cli = path.join(root, "node_modules", "prisma", "build", "index.js");
  if (!exists(cli)) throw new Error(`missing Prisma CLI at ${cli}`);
  return cli;
}

/**
 * deps: connect() resolves a connected pg client; review(options) is the
 * migration preflight; run(label, nodeArgs) runs one Node step to completion.
 */
export async function releaseMigrate(options, deps) {
  const { connect, review, run, env, root, now = () => new Date(), clock, exists = existsSync } = deps;
  const timeoutMs = lockTimeout(env);
  const client = await connect();
  let lost = null;
  client.on?.("error", error => { lost ??= error; });
  const step = async (label, args) => {
    if (lost) throw new Error(`the session holding the release migration lock ended: ${lost.message}`);
    await run(label, args);
  };
  let migrated = false;
  try {
    await acquireMigrationLock(client, timeoutMs, clock);
    log("acquired the release migration lock");
    if (!options.skipMigrate) {
      await review({ allowUnreviewed: options.allowUnreviewed });
      if (options.preMigrateBackup) {
        await snapshotBeforeMigrating({ client, root, env, run: step, now, backupDir: options.backupDir, snapshotRecord: options.snapshotRecord });
      }
      await step("prisma migrate deploy", [prismaCli(root, exists), "migrate", "deploy"]);
      migrated = true;
    }
    if (options.seed) await step("seed", entryPoint(root, "dist/seed.js", "prisma/seed.ts", exists));
  } finally {
    // Ending the session releases the lock, also after a failed step.
    await client.end().catch(() => undefined);
  }
  if (!migrated) return;
  // Data-only and idempotent under its own per-schema lock. Another process
  // holding that lock is finishing the same work, so by default contention
  // defers it with a warning; --strict-backfill makes contention fatal too.
  const backfill = [path.join(root, "scripts", "backfill-job-detail-links.mjs")];
  if (!options.strictBackfill) backfill.push("--defer-on-lock-failure");
  await run("job detail backfill", backfill);
}

function runNode(label, args, root) {
  return new Promise((resolve, reject) => {
    log(`running ${label}`);
    const child = spawn(process.execPath, args, { cwd: root, env: process.env, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${label} failed (${signal ? `signal ${signal}` : `exit ${code}`})`));
    });
  });
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  // Prisma, the preflight and the seeds resolve the release from the working directory.
  process.chdir(ROOT);
  dotenv({ path: [".env.runtime", ".env.local", ".env"], quiet: true });
  const connectionString = resolveComposeDatabaseUrl(process.env);
  if (!connectionString) throw new Error("DATABASE_URL is required");
  process.env.DATABASE_URL = connectionString;
  await releaseMigrate(options, {
    env: process.env,
    root: ROOT,
    review: checkPending,
    run: (label, args) => runNode(label, args, ROOT),
    connect: async () => {
      const client = new pg.Client({ connectionString, connectionTimeoutMillis: 15_000 });
      await client.connect();
      return client;
    },
  });
  log("release migration complete");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(`[release-migrate] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
