#!/usr/bin/env node
// node scripts/release-migrate.mjs [--seed] [--pre-migrate-backup [--backup-dir <dir>] [--snapshot-record <file>]]
//   [--allow-unreviewed] [--skip-migrate] [--verify-restored-secrets]
// node scripts/release-migrate.mjs --rotate-encryption-key
//
// The one release migration that the Docker entrypoint, deploy/install.sh,
// deploy/upgrade.sh, deploy/windows/publish-release.ps1, the
// portable deployment package and scripts/restore.mjs run, so every
// installation reaches the same data state. Under a bounded PostgreSQL session
// advisory lock it reviews the pending migrations
// (deploy/check-upgrade-migrations.mjs), optionally snapshots a database that
// already holds data before either of the next two steps changes it, applies
// the migrations, seals stored secrets an older
// release left in another form (scripts/seal-stored-secrets.ts: it needs
// ENCRYPTION_KEY, which SQL cannot use) and optionally runs the seed.
// Every step is idempotent: rerunning after a failure resumes the release.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
/** The exit code of `seal-stored-secrets --pending` when stored secrets wait to be sealed (0 when none do). */
export const SEAL_PENDING_EXIT_CODE = 3;
const MAX_LOCK_TIMEOUT_MS = 3_600_000;

const log = message => console.log(`[release-migrate] ${message}`);
const warn = message => console.warn(`[release-migrate] ${message}`);

const flags = {
  "rotate-encryption-key": "rotateEncryptionKey",
  seed: "seed",
  "pre-migrate-backup": "preMigrateBackup",
  "skip-migrate": "skipMigrate",
  "allow-unreviewed": "allowUnreviewed",
  "verify-restored-secrets": "verifyRestoredSecrets",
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
  if (options.rotateEncryptionKey && argv.length !== 1) throw new Error("--rotate-encryption-key must be used alone");
  if ((options.backupDir !== undefined || options.snapshotRecord !== undefined) && !options.preMigrateBackup) {
    throw new Error("--backup-dir and --snapshot-record describe the --pre-migrate-backup snapshot; add --pre-migrate-backup");
  }
  if (options.skipMigrate) {
    if (!options.seed) throw new Error("--skip-migrate only runs the seed; add --seed");
    if (options.preMigrateBackup || options.allowUnreviewed || options.verifyRestoredSecrets) {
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

// Reserve one slot for this release even if the clock moved backwards.
export function snapshotsToPrune(names, keepSetting, protectedName) {
  const keep = Math.max(1, /^\d+$/.test(keepSetting ?? "") ? Number(keepSetting) : 5);
  const remaining = protectedName ? keep - 1 : keep;
  return names.filter(name => name !== protectedName)
    .map(name => ({ name, stamp: SNAPSHOT_NAME.exec(name)?.[1] })).filter(snapshot => snapshot.stamp)
    .sort((a, b) => b.stamp.localeCompare(a.stamp) || b.name.localeCompare(a.name)).slice(remaining).map(snapshot => snapshot.name);
}

function verifySnapshot(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) throw new Error(`missing or empty pre-migration snapshot: ${file}`);
}

// A migration rewrites the schema in place and only an older release can be
// started again; the sealing step rewrites stored secrets. Dump a populated
// database before either changes it: with migrations pending, or with nothing
// to migrate but stored secrets to seal. When the dump fails, nothing is applied.
async function snapshotBeforeMigrating({ client, root, env, run, probe, exists, now, backupDir, snapshotRecord }) {
  if (env.SKIP_PRE_MIGRATE_BACKUP === "true") {
    warn("SKIP_PRE_MIGRATE_BACKUP=true, applying migrations without a pre-migration snapshot");
    return;
  }
  const state = await migrationState(client, applicationSchema(env), shippedMigrations(root));
  if (state === "fresh") return;
  if (state === "current" && await probe("stored secrets check", [...sealStep(root, exists), "--pending"]) !== SEAL_PENDING_EXIT_CODE) return;
  const dir = backupDir || env.BACKUP_DIR || path.join(root, "backups");
  const file = path.join(dir, snapshotName(now()));
  log(`${state === "pending" ? "pending migrations" : "stored secrets to seal"}; writing a database snapshot to ${file} first`);
  try {
    await run("pre-migration snapshot", [path.join(root, "scripts", "backup.mjs"), file]);
  } catch (error) {
    throw new Error(`${error.message}, so ${state === "pending" ? "no migration was applied" : "no stored secret was sealed"}. ` +
      `Free space in ${dir} or use a pg_dump that matches the server, or rerun once with SKIP_PRE_MIGRATE_BACKUP=true to migrate without it`, { cause: error });
  }
  verifySnapshot(file);
  for (const name of snapshotsToPrune(readdirSync(dir), env.PRE_MIGRATE_BACKUP_KEEP, path.basename(file))) {
    try {
      rmSync(path.join(dir, name), { force: true });
    } catch (error) {
      warn(`kept older snapshot ${name}: ${error.message}`);
    }
  }
  verifySnapshot(file);
  if (snapshotRecord) writeFileSync(snapshotRecord, `${file}\n`);
  return file;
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

const sealStep = (root, exists) => entryPoint(root, "dist/seal-stored-secrets.js", "scripts/seal-stored-secrets.ts", exists);

function prismaCli(root, exists) {
  const cli = path.join(root, "node_modules", "prisma", "build", "index.js");
  if (!exists(cli)) throw new Error(`missing Prisma CLI at ${cli}`);
  return cli;
}

/**
 * deps: connect() resolves a connected pg client; review(options) is the
 * migration preflight; run(label, nodeArgs) runs one Node step to completion;
 * probe(label, nodeArgs) runs a step that only reads and resolves its exit code
 * (0 or SEAL_PENDING_EXIT_CODE).
 */
export async function releaseMigrate(options, deps) {
  const { connect, review, run, probe, env, root, now = () => new Date(), clock, exists = existsSync } = deps;
  const timeoutMs = lockTimeout(env);
  const client = await connect();
  const lock = new AbortController();
  let releasing = false;
  const lost = error => {
    if (!releasing) lock.abort(new Error(
      `the session holding the release migration lock ended: ${error.message}. Migration outcome uncertain, reconcile database state before retrying`,
      { cause: error },
    ));
  };
  client.on?.("error", lost);
  client.on?.("end", () => lost(new Error("unexpected disconnect")));
  const verifyLock = async () => {
    lock.signal.throwIfAborted();
    try {
      const { rows } = await client.query({
        text: `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_locks
          WHERE locktype = 'advisory' AND pid = pg_catalog.pg_backend_pid() AND granted
          AND classid = $1::oid AND objid = $2::oid AND objsubid = 2 AND mode = 'ExclusiveLock') AS held`,
        values: [...MIGRATION_LOCK_KEY], query_timeout: timeoutMs,
      });
      if (rows[0]?.held !== true) lost(new Error("advisory lock no longer held"));
    } catch (error) {
      lost(error);
    }
    lock.signal.throwIfAborted();
  };
  const step = async (label, args, runner = run) => {
    lock.signal.throwIfAborted();
    try {
      return await runner(label, args, lock.signal);
    } finally {
      await verifyLock();
    }
  };
  let snapshot;
  try {
    await acquireMigrationLock(client, timeoutMs, clock);
    lock.signal.throwIfAborted();
    log("acquired the release migration lock");
    if (options.rotateEncryptionKey) {
      await step("rotate stored secrets", [...sealStep(root, exists), "--rotate"]);
      return;
    }
    if (!options.skipMigrate) {
      await review({ allowUnreviewed: options.allowUnreviewed });
      await verifyLock();
      if (options.preMigrateBackup) {
        snapshot = await snapshotBeforeMigrating({
          client, root, env, run: step, probe: (label, args) => step(label, args, probe), exists, now,
          backupDir: options.backupDir, snapshotRecord: options.snapshotRecord,
        });
      }
      await step("prisma migrate deploy", [prismaCli(root, exists), "migrate", "deploy"]);
      const seal = sealStep(root, exists);
      if (options.verifyRestoredSecrets) seal.push("--verify-restored-secrets");
      await step("seal stored secrets", seal);
    }
    if (options.seed) await step("seed", entryPoint(root, "dist/seed.js", "prisma/seed.ts", exists));
    if (snapshot) verifySnapshot(snapshot);
    lock.signal.throwIfAborted();
  } catch (error) {
    lock.signal.throwIfAborted();
    throw error;
  } finally {
    releasing = true;
    // Ending the session releases the lock, also after a failed step.
    await client.end().catch(() => undefined);
  }
}

function terminateTree(child, signal) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const result = spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
      windowsHide: true, stdio: "ignore", timeout: 5_000,
    });
    if (result.status === 0) return;
  } else {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // The group may already have exited.
    }
  }
  child.kill(signal);
}

export function runNode(label, args, root, signal, { env = process.env, stopSignal = "SIGTERM", exitCodes = [0] } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const grouped = Boolean(signal) && process.platform !== "win32";
    const child = spawn(process.execPath, args, {
      cwd: root, env, stdio: "inherit", detached: grouped, windowsHide: true,
    });
    let forceKill;
    let childError;
    let interruptedBy;
    let terminating = false;
    const terminate = () => {
      if (terminating) return;
      terminating = true;
      terminateTree(child, stopSignal);
      forceKill = setTimeout(() => terminateTree(child, "SIGKILL"), 5_000);
    };
    const signalHandlers = [];
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const handler = () => {
        interruptedBy ??= sig;
        terminate();
      };
      signalHandlers.push([sig, handler]);
      process.on(sig, handler);
    }
    signal?.addEventListener("abort", terminate, { once: true });
    child.on("error", error => { childError = error; });
    child.once("close", (code, killedBy) => {
      clearTimeout(forceKill);
      signal?.removeEventListener("abort", terminate);
      for (const [sig, handler] of signalHandlers) process.off(sig, handler);
      if (signal?.aborted || interruptedBy) {
        // The CLI can exit on TERM before its schema engine exits.
        if (grouped) terminateTree(child, "SIGKILL");
        reject(signal?.aborted ? signal.reason : new Error(`${label} interrupted by ${interruptedBy}`));
      } else if (childError) reject(childError);
      else if (exitCodes.includes(code)) resolve(code);
      else reject(new Error(`${label} failed (${killedBy ? `signal ${killedBy}` : `exit ${code}`})`));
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
    run: (label, args, signal) => {
      log(`running ${label}`);
      return runNode(label, args, ROOT, signal);
    },
    probe: (label, args, signal) => {
      log(`running ${label}`);
      return runNode(label, args, ROOT, signal, { exitCodes: [0, SEAL_PENDING_EXIT_CODE] });
    },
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
