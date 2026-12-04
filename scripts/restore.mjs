#!/usr/bin/env node
/**
 * Cross-platform restore runner (Node implementation of scripts/restore-db.sh,
 * restore-files.sh, restore-full.sh) used on Windows hosts.
 *
 * Usage:
 *   node scripts/restore.mjs database <backup.sql.gz>
 *   node scripts/restore.mjs files <files.tar.gz> <appDir>
 *   node scripts/restore.mjs full <full.tar.gz> <all|database|files> <appDir>
 *
 * Env: APP_DIR, ENV_FILE (relative to the target installation, default .env.local),
 *      CONFIRM_RESTORE=1 (every component is destructive), PG_INSTALL_DIR, TAR_BIN,
 *      RESTORE_DATABASE_KEY_SHA256 (files only, when installing the key for a separately restored database),
 *      VCONTROLHUB_SERVICE_UNITS (systemd units that must be stopped; default
 *      SERVICE_PREFIX/APP_SLUG + next, worker, ssh-ws and installed backup units; "none" when
 *      the platform is not run by systemd on this host — the operator then
 *      confirms that every instance is stopped).
 *
 * Restore is OFFLINE ONLY. Web requests, workers, agent callbacks, schedules
 * and terminal sessions all write to the database and the file tree; none of
 * them can be safely paused from inside the running platform. The operator
 * must stop every platform instance and keep it stopped until the restore has
 * finished. This runner checks that prerequisite; it cannot enforce it:
 *  - every listed systemd unit must be confirmed stopped (fails safe: a unit
 *    that is running, transitional, not found or whose state cannot be read,
 *    or a host without systemctl, refuses unless VCONTROLHUB_SERVICE_UNITS=none);
 *  - the database import begins, inside its single transaction, by refusing
 *    if any other client is connected to the target database, and the same
 *    check runs again before files are copied.
 * These are point-in-time checks. A client that connects after them (an
 * instance on another host, a custom unit name not listed, a manual start)
 * is not excluded; table locks taken by the import only cover the tables it
 * has already touched, and nothing fences the file phase.
 * Restore runbook: docs/audit-verification-2026-10-12.zh-CN.md (R04).
 */
import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createGunzip } from "node:zlib";
import { pipeline } from "node:stream/promises";

import {
  acquireRestoreLock,
  checkRestoreSchema,
  checkedDatabaseDump,
  createPsqlMetaCommandFilter,
  inspectArchive,
  applicationSchema,
  extractRestoreFiles,
  extractDatabaseMember,
  ENV_MEMBERS,
  RECOVERY_KEY_MEMBER,
  fileVersionDir,
  findBinary,
  parseEnvFile,
  makeLogger,
  pgConnection,
  psqlSupportsRestrict,
  readEnvFile,
  redactConnectionString,
  optionalRestoreUnitStopped,
  resolveComposeDatabaseUrl,
  restoreServiceUnits,
  resolveRestoreAppUser,
  restoreNodeInvocation,
  runBinary,
  stableInstallRoot,
} from "./lib/backup-common.mjs";

import { applyFileOverlays } from "./lib/restore-file-overlay.mjs";

const { log } = makeLogger("restore");
function fail(message) { throw new Error(message); }
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = process.env.APP_DIR?.trim() || path.resolve(SCRIPT_DIR, "..");

function targetEnvPath(appDir) {
  return path.resolve(appDir, process.env.ENV_FILE?.trim() || ".env.local");
}

/** Unlike backup, a missing explicitly named env file is fatal; without ENV_FILE, an explicit process DATABASE_URL is accepted (e.g. Compose recovery container). */
async function loadEnvFile(appDir) {
  const file = targetEnvPath(appDir);
  const envFile = await readEnvFile(file);
  if (envFile) return envFile;
  if (!process.env.ENV_FILE?.trim() && resolveComposeDatabaseUrl(process.env)) {
    return {};
  }
  fail(`Missing env file: ${file}`);
}

function assertRestoreConfirmed() {
  if (process.env.CONFIRM_RESTORE !== "1") {
    fail("Restore is destructive. Re-run with CONFIRM_RESTORE=1 after taking a fresh backup.");
  }
}

const OFFLINE_HINT = "Stop every VControlHub service (web, worker, SSH proxy, backup timer and service) and any other database client, then retry; start the services again after the restore.";

const DEPLOY_LOCK = process.env.DEPLOY_LOCK?.trim() || "/run/lock/vcontrolhub-deploy.lock";

/**
 * deploy.sh holds DEPLOY_LOCK for its whole run and keeps its PID in it (the
 * PID is cleared on release). On Windows, publish-release.ps1 holds an
 * exclusive FileShare.None lock on <installRoot>/.windows-deploy.lock.
 */
async function assertNoDeploymentRunning(lockRoot) {
  const content = await fs.readFile(DEPLOY_LOCK, "utf8").catch(() => "");
  const pid = Number.parseInt(content.trim(), 10);
  if (Number.isInteger(pid) && pid > 0) {
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (error) {
      alive = error?.code === "EPERM";
    }
    if (alive) fail(`a deployment is running (deploy.sh pid ${pid} holds ${DEPLOY_LOCK}); wait for it to finish before restoring`);
  }
  if (lockRoot) {
    const winLock = path.join(lockRoot, ".windows-deploy.lock");
    try {
      const handle = await fs.open(winLock, "r+");
      await handle.close();
    } catch (error) {
      if (error?.code && error.code !== "ENOENT") {
        fail(`a Windows deployment is running (${winLock} is exclusively locked); wait for it to finish before restoring`);
      }
    }
  }
}

const NON_SYSTEMD_HINT = "If the platform does not run under systemd on this host, stop every instance yourself and re-run with VCONTROLHUB_SERVICE_UNITS=none.";
// Only these mean "not running". Running and transitional states, "unknown",
// errors and missing output all mean the stop cannot be confirmed.
const STOPPED_ACTIVE_STATES = new Set(["inactive", "failed"]);
const KNOWN_LOAD_STATES = new Set(["loaded", "masked"]);

function restorePrefix(runtime, env) {
  return process.env.SERVICE_PREFIX || runtime?.SERVICE_PREFIX || env?.SERVICE_PREFIX || runtime?.APP_SLUG || env?.APP_SLUG || process.env.APP_SLUG;
}

/**
 * The platform's systemd units; none may be running during a restore. Fails
 * safe: anything but a unit positively reported as stopped refuses. A unit
 * systemd does not know ("not-found") refuses too — with other unit names the
 * default list would otherwise pass while the real units keep running.
 */
async function assertPlatformServicesStopped(appDir) {
  const configured = process.env.VCONTROLHUB_SERVICE_UNITS;
  if (configured?.trim().toLowerCase() === "none") {
    log("VCONTROLHUB_SERVICE_UNITS=none: no service-manager check; the operator confirmed every platform instance is stopped.");
    return;
  }
  const env = configured === undefined ? await readEnvFile(targetEnvPath(appDir)) : null;
  const runtime = configured === undefined && !process.env.SERVICE_PREFIX ? await readEnvFile(path.join(appDir, ".env.runtime")) : null;
  const inventory = configured === undefined ? restoreServiceUnits(restorePrefix(runtime, env)) : null;
  const units = inventory ? inventory.services : configured.split(/[\s,]+/).filter(Boolean);
  if (units.length === 0) fail(`VCONTROLHUB_SERVICE_UNITS is empty. List the platform's systemd units. ${NON_SYSTEMD_HINT}`);
  const systemctl = process.platform === "win32" ? null : await findBinary("systemctl");
  if (!systemctl) fail(`OFFLINE RESTORE REQUIRED: cannot confirm that ${units.join(", ")} are stopped (systemctl not available). ${NON_SYSTEMD_HINT}`);
  const unconfirmed = [];
  const readUnitState = (unit) => {
    const result = spawnSync(systemctl, ["show", "-p", "LoadState", "-p", "ActiveState", "--", unit], { encoding: "utf8" });
    const ok = !result.error && result.status === 0;
    const properties = Object.fromEntries(
      (ok ? result.stdout || "" : "")
        .split(/\r?\n/)
        .map((line) => line.split("="))
        .filter((pair) => pair.length === 2),
    );
    return { ok, load: properties.LoadState, active: properties.ActiveState };
  };
  for (const unit of units) {
    const { load, active } = readUnitState(unit);
    if (!KNOWN_LOAD_STATES.has(load)) unconfirmed.push(`${unit} (${load || "state unknown"})`);
    else if (!STOPPED_ACTIVE_STATES.has(active)) unconfirmed.push(`${unit} (${active || "state unknown"})`);
  }
  // When using the default unit set, also refuse if the nightly backup timer or
  // service is installed and still active (or if systemctl itself fails).
  if (inventory) {
    for (const unit of [inventory.timer, inventory.backup]) {
      const state = readUnitState(unit);
      if (!optionalRestoreUnitStopped(state)) unconfirmed.push(`${unit} (${state.active || "state unknown"})`);
    }
  }
  if (unconfirmed.length > 0) {
    fail(`OFFLINE RESTORE REQUIRED: ${unconfirmed.join(", ")} not confirmed stopped. ${OFFLINE_HINT} ${NON_SYSTEMD_HINT}`);
  }
}

export const OTHER_CLIENTS_SQL =
  "SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND (backend_type IS NULL OR backend_type NOT IN ('autovacuum worker'))";

/**
 * First statement of the import transaction. A web/worker process (or another
 * restore) that is connected fails the whole transaction before anything is
 * dropped. This is a point-in-time check, not a fence: a client that connects
 * afterwards is not refused (it only waits on tables the import has already
 * locked). Keeping every instance stopped remains the operator's job.
 */
const OFFLINE_GUARD_SQL = `DO $vch_offline$ DECLARE other integer; BEGIN
  ${OTHER_CLIENTS_SQL} INTO other;
  IF other > 0 THEN RAISE EXCEPTION 'OFFLINE RESTORE REQUIRED: % other client connection(s) to this database. ${OFFLINE_HINT}', other; END IF;
END $vch_offline$;
`;

/**
 * Second statement: make the database the backup. A dump made with --clean
 * drops only the objects it contains, so tables and enum types created after
 * the backup (by later migrations) stayed. One referencing an older table made
 * the whole restore fail ("other objects depend on it"; any backup older than
 * a table with a foreign key to an existing one); the others kept today's rows
 * and refused the upgrade's own CREATE afterwards. Inside the import
 * transaction, so a dump that fails still leaves everything as it was. Only
 * objects owned by this role in the configured application schema.
 */
export function resetSchemaSql(schema) {
  const encoded = Buffer.from(schema).toString("hex");
  return `DO $vch_reset$ DECLARE r record; ext record; s text := convert_from(decode('${encoded}','hex'),'UTF8'); BEGIN
  -- Ensure custom application schemas exist before replaying filtered dumps
  -- (target-schema CREATE/DROP/COMMENT statements are stripped from the dump
  -- stream so non-owner restores into public preserve its owner and ACL).
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = s) THEN
    EXECUTE format('CREATE SCHEMA %I', s);
  END IF;
  -- Shared databases require a role scoped to this installation. Reject a
  -- superuser or inherited writes to sibling schemas instead of relying on
  -- parsing alone to sandbox server-side triggers or extension behavior.
  IF EXISTS (SELECT FROM pg_namespace n WHERE n.nspname <> s AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
    AND (has_schema_privilege(n.oid, 'CREATE') OR EXISTS (SELECT FROM pg_class c WHERE c.relnamespace = n.oid
      AND ((c.relkind = 'S' AND has_sequence_privilege(c.oid, 'UPDATE,USAGE')) OR (c.relkind IN ('r','p','v','m','f')
      AND (has_table_privilege(c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER') OR has_any_column_privilege(c.oid, 'INSERT,UPDATE'))))))) THEN
    RAISE EXCEPTION 'Shared database restore requires a dedicated role with no write privileges in sibling schemas';
  END IF;
  -- Refuse to drop application tables/types if any object in ANOTHER schema depends on them
  -- (e.g. a reporting view in another schema). Never silently delete cross-schema dependents via CASCADE.
  SELECT dep_ns.nspname AS dep_schema, dep_rel.relname AS dep_name INTO ext
  FROM pg_depend d
  JOIN pg_class ref_rel ON d.refclassid = 'pg_class'::regclass AND d.refobjid = ref_rel.oid
  JOIN pg_namespace ref_ns ON ref_ns.oid = ref_rel.relnamespace
  LEFT JOIN pg_rewrite rw ON d.classid = 'pg_rewrite'::regclass AND d.objid = rw.oid
  LEFT JOIN pg_constraint con ON d.classid = 'pg_constraint'::regclass AND d.objid = con.oid
  JOIN pg_class dep_rel ON dep_rel.oid = COALESCE(rw.ev_class, con.conrelid, CASE WHEN d.classid = 'pg_class'::regclass THEN d.objid END)
  JOIN pg_namespace dep_ns ON dep_ns.oid = dep_rel.relnamespace
  WHERE ref_ns.nspname = s
    AND ref_rel.relowner = current_user::regrole
    AND dep_ns.nspname <> s
    AND d.deptype IN ('n', 'a')
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Refusing restore reset: external object %.% depends on application schema %', ext.dep_schema, ext.dep_name, s;
  END IF;
  -- Drop views in the application schema owned by current_user first.
  LOOP
    SELECT c.relname, c.relkind INTO r FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = s AND c.relkind IN ('v', 'm') AND c.relowner = current_user::regrole
        AND NOT EXISTS (SELECT FROM pg_depend d JOIN pg_rewrite w ON w.oid = d.objid
          WHERE d.classid = 'pg_rewrite'::regclass AND d.refclassid = 'pg_class'::regclass
          AND d.refobjid = c.oid AND w.ev_class <> c.oid) LIMIT 1;
    EXIT WHEN NOT FOUND;
    IF r.relkind = 'm' THEN
      EXECUTE format('DROP MATERIALIZED VIEW IF EXISTS %I.%I RESTRICT', s, r.relname);
    ELSE
      EXECUTE format('DROP VIEW IF EXISTS %I.%I RESTRICT', s, r.relname);
    END IF;
  END LOOP;
  IF EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = s AND c.relkind IN ('v','m') AND c.relowner = current_user::regrole) THEN
    RAISE EXCEPTION 'Cannot safely remove dependent views in schema %', s;
  END IF;
  -- Drop foreign keys among application tables so tables can be dropped with RESTRICT in any order.
  FOR r IN SELECT c.conname, rel.relname FROM pg_constraint c
    JOIN pg_class rel ON rel.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = rel.relnamespace
    WHERE n.nspname = s AND c.contype = 'f' AND rel.relowner = current_user::regrole LOOP
    EXECUTE format('ALTER TABLE %I.%I DROP CONSTRAINT IF EXISTS %I RESTRICT', s, r.relname, r.conname);
  END LOOP;
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = s AND tableowner = current_user LOOP
    EXECUTE format('DROP TABLE IF EXISTS %I.%I RESTRICT', s, r.tablename);
  END LOOP;
  -- DROP TABLE removed the triggers, but an older dump cannot name their functions.
  FOR r IN SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = s AND p.pronargs = 0 AND p.prorettype = 'pg_catalog.trigger'::regtype
      AND p.proowner = current_user::regrole AND p.proname IN (
        'vch_reset_connection_evidence', 'vch_reset_storage_evidence', 'vch_record_command_success',
        'vch_cancel_disabled_agent_jobs', 'vch_revoke_file_shares', 'vch_remove_detached_file_share')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass
        AND d.objid = p.oid AND d.deptype = 'e') LOOP
    EXECUTE format('DROP FUNCTION %I.%I() RESTRICT', s, r.proname);
  END LOOP;
  FOR r IN SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = s AND t.typtype = 'e' AND t.typowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) LOOP
    EXECUTE format('DROP TYPE IF EXISTS %I.%I RESTRICT', s, r.typname);
  END LOOP;
END $vch_reset$;
`;
}

// A separate psql command runs after stdin, inside the same transaction.
// Even an unexpected EOF must pass this guard before psql can commit.
function verifyRestoreSql(schema) {
  const encoded = Buffer.from(schema).toString("hex");
  return `DO $vch_verify$ BEGIN
  PERFORM set_config('search_path', format('%I, pg_catalog', convert_from(decode('${encoded}', 'hex'), 'UTF8')), true);
  IF current_setting('vch.restore_complete', true) IS DISTINCT FROM 'yes'
     OR NOT EXISTS (SELECT 1 FROM "User")
     OR NOT EXISTS (SELECT 1 FROM "Role")
     OR to_regclass('"StorageNode"') IS NULL
     OR to_regclass('servers') IS NULL THEN
    RAISE EXCEPTION 'Incomplete VControlHub database backup';
  END IF;
  IF to_regclass('_prisma_migrations') IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) THEN
      RAISE EXCEPTION 'Backup has no completed application migrations';
    END IF;
  END IF;
END $vch_verify$;`;
}

/** Same check as a standalone query, for the file phase. */
async function assertNoOtherDatabaseClients({ psql, connArgs, childEnv }) {
  const { stdout } = await runBinary(psql, ["-X", "-q", "-t", "-A", "-c", OTHER_CLIENTS_SQL, ...connArgs], { env: childEnv });
  const other = Number.parseInt(stdout.trim(), 10);
  if (!Number.isInteger(other)) fail(`could not verify that the platform is offline (unexpected psql output: ${stdout.trim().slice(0, 200)})`);
  if (other > 0) fail(`OFFLINE RESTORE REQUIRED: ${other} other client connection(s) to the database. ${OFFLINE_HINT}`);
}

async function prepareDatabaseRestore(appDir, { importing = false } = {}) {
  assertRestoreConfirmed();
  const envFile = await loadEnvFile(appDir);
  const env = { ...process.env, ...envFile, APP_DIR: appDir };
  const psql = await findBinary("psql");
  if (!psql) fail("psql not found. Install PostgreSQL client tools or set PG_INSTALL_DIR.");
  const { connArgs, childEnv } = pgConnection(env);
  let appUser;
  if (importing) {
    const runtime = await readEnvFile(path.join(appDir, ".env.runtime"));
    const systemd = process.platform !== "win32" && process.env.VCONTROLHUB_SERVICE_UNITS?.trim().toLowerCase() !== "none";
    appUser = await resolveRestoreAppUser({
      explicit: process.env.APP_USER, runtime, env: envFile, prefix: restorePrefix(runtime, envFile), systemd, uid: process.getuid?.(),
    });
  }
  return { psql, connArgs, childEnv, appDir, appUser, schema: applicationSchema(env) };
}

async function restoreDatabase(backupFile, { psql, connArgs, childEnv, schema }) {
  log(`Restoring ${backupFile} into configured database`);
  // --single-transaction (with `-f -`, which psql requires for it to apply to
  // stdin) makes the dump all-or-nothing. ON_ERROR_STOP alone stops at the
  // first error but leaves every DROP/CREATE/COPY before it committed, i.e. a
  // half-restored database.
  const versionProbe = await runBinary(psql, ["--version"], { env: childEnv }).catch(() => ({ stdout: "" }));
  if (!psqlSupportsRestrict(versionProbe.stdout)) {
    fail(
      `psql (${versionProbe.stdout.trim() || "unknown version"}) does not support CVE-2025-8714 \\restrict protection (requires 13.22+, 14.19+, 15.14+, 16.10+, 17.6+, or 18+). Upgrade postgresql-client before restoring.`,
    );
  }
  const child = spawn(psql, ["-X", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-f", "-", "-c", verifyRestoreSql(schema), ...connArgs], { stdio: ["pipe", "ignore", "pipe"], env: childEnv });
  // Use a dedicated restore role owning only this installation's objects. In
  // shared databases it must not be a superuser or have writes in sibling schemas.
  child.stdin.write("SET LOCAL search_path = pg_catalog;\n");
  child.stdin.write(OFFLINE_GUARD_SQL);
  child.stdin.write("SET LOCAL standard_conforming_strings = on;\n");
  child.stdin.write(resetSchemaSql(schema));
  child.stdin.write(`SET LOCAL search_path = pg_catalog, "${schema.replaceAll('"', '""')}", pg_temp;\n`);
  // Enable psql's native CVE-2025-8714 restricted mode with an unguessable
  // session key before streaming any dump bytes so psql itself refuses all
  // client-side meta-commands regardless of SQL lexing or dynamic SQL.
  child.stdin.write(`\\restrict ${randomBytes(24).toString("hex")}\n`);
  const source = createReadStream(backupFile);
  const gunzip = backupFile.endsWith(".gz") ? createGunzip() : null;
  const completed = new Promise((resolve, reject) => {
    // ON_ERROR_STOP: without it psql continues past SQL errors and exits 0, so
    // a truncated/corrupt dump would "restore" as a half-dropped half-restored
    // database while this tool reports success — the worst failure mode during
    // incident recovery.
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-16 * 1024);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`psql exited with code ${code}: ${redactConnectionString(stderr).trim()}`));
    });
  });
  try {
    await Promise.all([
      completed,
      pipeline(
        source,
        ...(gunzip ? [gunzip] : []),
        createPsqlMetaCommandFilter({ dropRestrictLines: true, targetSchema: schema }),
        checkedDatabaseDump,
        async function* (chunks) {
          yield* checkRestoreSchema(chunks, schema);
          yield "\nSET LOCAL vch.restore_complete = 'yes';\n";
        },
        child.stdin,
      ),
    ]);
  } finally {
    source.destroy();
    gunzip?.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await completed.catch(() => undefined);
  }
  log("Restore completed");
}

// Match whole dotenv assignments so a key-looking line inside a different
// multiline value is preserved. Keep target comments and surrounding layout.
function setRecoveryKey(content, quotedKey) {
  const assignment = /^([ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*)('(?:\\'|[^'])*'|"(?:\\"|[^"])*"|`(?:\\`|[^`])*`|[^#\r\n]*)([ \t]*(?:#[^\r\n]*)?)$/gm;
  let replaced = false;
  const result = content.replace(assignment, (line, prefix, name, _value, comment) => {
    if (name !== "ENCRYPTION_KEY") return line;
    replaced = true;
    return prefix + quotedKey + comment;
  });
  return replaced ? result : `${content}${content && !content.endsWith("\n") ? "\n" : ""}ENCRYPTION_KEY=${quotedKey}\n`;
}

// The archive's deployment settings belong to its source host. Render only
// the data-encryption key into the target's own environment text. Defer this
// preparation until the archive has been validated, before any database write.
export async function prepareRecoveryEnvironment(staging, appDir, installKey) {
  let key;
  const sourceMembers = new Set();
  const recoveryKeyFile = path.join(staging, RECOVERY_KEY_MEMBER);
  if (await pathExists(recoveryKeyFile)) {
    const parsed = JSON.parse(await fs.readFile(recoveryKeyFile, "utf8"));
    await fs.unlink(recoveryKeyFile);
    if (typeof parsed?.key === "string" && parsed.key.trim()) {
      const expectedSha = typeof parsed.sha256 === "string" ? parsed.sha256.toLowerCase() : "";
      if (expectedSha && createHash("sha256").update(parsed.key).digest("hex") !== expectedSha) {
        fail("Archived recovery encryption key checksum mismatch");
      }
      key = parsed.key;
    }
  }
  for (const name of ENV_MEMBERS) {
    const file = path.join(staging, name);
    if (!(await pathExists(file))) continue;
    const value = parseEnvFile(await fs.readFile(file, "utf8")).ENCRYPTION_KEY;
    if (value) {
      if (!key) key = value;
      sourceMembers.add(name);
    }
    await fs.unlink(file);
  }
  // Unknown dotenv variants could otherwise override connection settings.
  for (const name of await fs.readdir(staging)) {
    if (/^\.env(?:$|\.)/i.test(name)) await fs.rm(path.join(staging, name), { recursive: true, force: true });
  }
  // For a split restore, the operator supplies the known fingerprint of the
  // key for the restored database. Keep the current environment by default.
  if (installKey && isComposeRestore()) {
    const runtime = process.env.ENCRYPTION_KEY;
    const fingerprint = value => createHash("sha256").update(value).digest("hex");
    if (!key || !runtime || fingerprint(key) !== fingerprint(runtime)) {
      fail("Cannot verify the archived ENCRYPTION_KEY against the recovery container. Set ENCRYPTION_KEY in the host Compose .env (or its overriding shell environment) to the original backup key, then retry before starting app.");
    }
    return; // Compose injects the verified host key; container env files are not authoritative.
  }
  if (!installKey) {
    const expected = process.env.RESTORE_DATABASE_KEY_SHA256;
    if (expected === undefined) return;
    if (!key || !/^[a-f0-9]{64}$/i.test(expected) || createHash("sha256").update(key).digest("hex") !== expected.toLowerCase()) {
      fail("Archived encryption key does not match RESTORE_DATABASE_KEY_SHA256");
    }
  }
  if (!key) return;
  // Keep the literal safe for dotenv, systemd and shell-based installations.
  const quote = !key.includes("'") ? "'" : '"';
  if (/[\r\n\0]/.test(key) || (quote === '"' && /["\\$\x60]/.test(key))) {
    fail("Archived ENCRYPTION_KEY requires manual installation before restore");
  }
  for (const name of ENV_MEMBERS) {
    const target = path.join(appDir, name);
    const previous = await fs.readFile(target, "utf8").catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const current = previous === null ? undefined : parseEnvFile(previous).ENCRYPTION_KEY;
    const runtime = name === ".env.local" || name === ".env.runtime";
    if (current === key || !(sourceMembers.has(name) || current !== undefined || (runtime && previous !== null))) continue;
    const merged = setRecoveryKey(previous ?? "", quote + key + quote);
    if (parseEnvFile(merged).ENCRYPTION_KEY !== key) fail(`Cannot merge the encryption key into ${name}`);
    await fs.writeFile(path.join(staging, name), merged, { mode: 0o600 });
  }
  // On Windows versioned installs (<root>/.vch-releases/current), merge the
  // recovered ENCRYPTION_KEY into <root>/.env.local's OWN current contents so
  // post-publish edits to the canonical root file are never reverted by the
  // release copy.
  const installRoot = stableInstallRoot(appDir);
  if (installRoot !== path.resolve(appDir)) {
    const rootEnvPath = path.join(installRoot, ".env.local");
    const previousRoot = await fs.readFile(rootEnvPath, "utf8").catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const currentRoot = previousRoot === null ? undefined : parseEnvFile(previousRoot).ENCRYPTION_KEY;
    if (currentRoot !== key && (sourceMembers.has(".env.local") || currentRoot !== undefined || previousRoot !== null)) {
      const mergedRoot = setRecoveryKey(previousRoot ?? "", quote + key + quote);
      if (parseEnvFile(mergedRoot).ENCRYPTION_KEY !== key) fail("Cannot merge the encryption key into install root .env.local");
      const rootEnvDir = `${staging}-install-root-env`;
      await fs.mkdir(rootEnvDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(rootEnvDir, ".env.local"), mergedRoot, { mode: 0o600 });
    }
  }
}

/**
 * Extract and vet the archive's files in a private staging directory. Nothing
 * in appDir changes until {@link applyStagedFiles}.
 */
async function stageFiles(archive, appDir, parent, plan, installKey = false) {
  if (!archive) fail("archive path is required");
  try { await fs.access(archive); } catch { fail(`archive not found: ${archive}`); }
  if (!appDir) fail("application directory is required");
  try {
    const info = await fs.stat(appDir);
    if (!info.isDirectory()) fail(`application directory not found: ${appDir}`);
  } catch {
    fail(`application directory not found: ${appDir}`);
  }

  const staging = path.join(parent, "files");
  await fs.mkdir(staging, { mode: 0o700 });
  const inspected = plan ?? await inspectArchive(archive);
  for (const root of inspected.externalRoots) log(`External data retained in the archive: ${root}`);
  await extractRestoreFiles(archive, staging, inspected);
  await prepareRecoveryEnvironment(staging, appDir, installKey);
  return staging;
}

/**
 * Overlay the staged files onto appDir. This merges: files created after the
 * backup are kept, files in the backup overwrite their current versions.
 */
async function applyStagedFiles(staging, appDir) {
  const versions = `${staging}-file-versions`;
  const overlays = [{ source: staging, destination: appDir }];
  const installRoot = stableInstallRoot(appDir);
  const rootEnvDir = `${staging}-install-root-env`;
  if (installRoot !== path.resolve(appDir) && await pathExists(path.join(rootEnvDir, ".env.local"))) {
    overlays.push({ source: rootEnvDir, destination: installRoot });
  }
  let historyTarget;
  if (await pathExists(versions)) {
    const envFile = (await readEnvFile(targetEnvPath(appDir))) ?? {};
    historyTarget = fileVersionDir({ ...process.env, ...envFile, APP_DIR: appDir });
    overlays.push({ source: versions, destination: historyTarget });
  }
  await applyFileOverlays(overlays);
  if (historyTarget) {
    log(`File history restored to ${historyTarget}`);
  }
  log(`Files restored to ${appDir}`);
}

async function restoreFiles(archive, appDir, databaseTarget, plan) {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "vch-restore-files-"));
  try {
    const staged = await stageFiles(archive, appDir, parent, plan);
    await assertPlatformServicesStopped(appDir);
    await assertNoOtherDatabaseClients(databaseTarget);
    await applyStagedFiles(staged, appDir);
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
}

async function pathExists(target) {
  try { await fs.access(target); return true; } catch { return false; }
}

/**
 * A backup made by an older version restores that version's schema and
 * migration history with it. The code about to start expects every migration
 * this installation ships, and the roles and permissions deploy.sh syncs right
 * after migrating: started on the old schema, the platform failed on each
 * missing column. Run the same two steps here, against the database just
 * restored. A directory without migrations is not an installation (a restore
 * into a scratch directory): say what to run instead.
 */
async function upgradeRestoredDatabase({ childEnv, appDir, appUser }) {
  const prismaCli = path.join(appDir, "node_modules", "prisma", "build", "index.js");
  const migrations = path.join(appDir, "prisma", "migrations");
  const manual = `run "npx prisma migrate deploy" and "node dist/seed.js" as the service user in the installation directory before starting the platform`;
  if (!(await pathExists(prismaCli)) || !(await pathExists(migrations)) || !childEnv.DATABASE_URL) {
    log(`No Prisma migrations or DATABASE_URL for ${appDir}; the schema was not upgraded: ${manual}.`);
    return;
  }
  try {
    const runtimeEnv = (await readEnvFile(path.join(appDir, ".env.runtime"))) ?? {};
    const runAppNode = (args, env) => {
      // runuser sets the account's supplementary groups too. Never retry as
      // root if the configured account or the privilege drop is unavailable.
      const [binary, argv] = restoreNodeInvocation(args, appUser, process.getuid?.());
      return runBinary(binary, argv, { cwd: appDir, env });
    };
    log("Applying this installation's database migrations to the restored database");
    await runAppNode([prismaCli, "migrate", "deploy"], childEnv);
    const seed = path.join(appDir, "dist", "seed.js");
    if (await pathExists(seed)) {
      log("Syncing roles and permissions");
      // The environment deploy.sh seeds with (.env.runtime when present), on
      // the database just restored.
      await runAppNode([seed], { ...childEnv, ...runtimeEnv, DATABASE_URL: childEnv.DATABASE_URL });
    } else {
      log(`No ${seed}: run the role and permission sync before starting the platform.`);
    }
  } catch (error) {
    fail(`DATABASE RESTORED, NOT UPGRADED: ${error instanceof Error ? error.message : String(error)}. The restored schema may be older than this installation: ${manual}.`);
  }
}

const isComposeRestore = () => process.env.VCONTROLHUB_DEPLOY_MODE?.toLowerCase() === "compose";

// flock operates on the inherited open file description. The parent retains
// the descriptor until the restore ends; SIGKILL/container exit releases it.
// Never unlink the inode: every recovery container must lock the same file.
export async function acquireComposeLock() {
  const dir = process.env.VCH_RESTORE_LOCK_DIR;
  if (!dir || !path.isAbsolute(dir)) fail("Configure VCH_RESTORE_LOCK_DIR on the shared Compose backup volume");
  const fd = await fs.open(path.join(dir, ".restore.flock"), "a", 0o600);
  const result = spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "inherit", fd.fd] });
  if (result.error || result.status !== 0) {
    await fd.close();
    fail("Cannot acquire shared Compose restore lock; check flock is installed and no other restore is running");
  }
  return () => fd.close();
}

async function main() {
  const [component, archive, componentArg, appDirArg] = process.argv.slice(2);
  if (!["database", "files", "full"].includes(component ?? "")) {
    fail("Usage: node scripts/restore.mjs <database|files|full> <archive> [component] [appDir]");
  }

  assertRestoreConfirmed();
  // Take the restore lock before looking for a deployment: deploy.sh takes
  // its lock first and then checks for ours, so with the same order on both
  // sides one of the two always sees the other.
  const targetDir = await fs.realpath((component === "full" ? appDirArg : componentArg) || APP_DIR);
  const lockRoot = stableInstallRoot(targetDir);
  const releaseLock = isComposeRestore() ? await acquireComposeLock() : await acquireRestoreLock(lockRoot);
  try {
    await assertNoDeploymentRunning(lockRoot);
    await assertPlatformServicesStopped(targetDir);
  } catch (error) {
    await releaseLock();
    throw error;
  }
  const startedAt = new Date().toISOString();
  try {
    await runRestore(component, archive, componentArg, targetDir);
    await appendRestoreHistory(archive, { component, which: componentArg ?? null, status: "COMPLETED", startedAt });
  } catch (error) {
    await appendRestoreHistory(archive, { component, which: componentArg ?? null, status: "FAILED", startedAt, error: redactConnectionString(error instanceof Error ? error.message : String(error)).slice(0, 2000) });
    throw error;
  } finally {
    await releaseLock();
  }
}

/** Outcome log next to the backup artifacts (outside the database being replaced). */
async function appendRestoreHistory(archive, entry) {
  if (!archive) return;
  const line = JSON.stringify({ ...entry, archive: path.basename(archive), finishedAt: new Date().toISOString() });
  await fs.appendFile(path.join(path.dirname(path.resolve(archive)), "restore-history.jsonl"), `${line}\n`).catch(() => undefined);
}

async function runRestore(component, archive, componentArg, targetDir) {
  if (component === "database") {
    if (!archive) fail("backup file path is required");
    try { await fs.access(archive); } catch { fail(`Backup file not found: ${archive}`); }
    const databaseTarget = await prepareDatabaseRestore(targetDir, { importing: true });
    await restoreDatabase(archive, databaseTarget);
    await upgradeRestoredDatabase(databaseTarget);
    return;
  }

  if (component === "files") {
    await restoreFiles(archive, targetDir, await prepareDatabaseRestore(targetDir));
    return;
  }

  // full
  const which = componentArg || "all";
  if (!["all", "database", "files"].includes(which)) fail(`invalid component: ${which}`);
  if (!archive) fail("archive path is required");
  try { await fs.access(archive); } catch { fail(`archive not found: ${archive}`); }

  const plan = await inspectArchive(archive);
  const { databaseMember } = plan;
  if (which !== "files" && !databaseMember) {
    fail("legacy FULL archive does not contain database.sql.gz; choose files-only restore");
  }

  // Pin the target connection throughout database import and migration.
  const databaseTarget = await prepareDatabaseRestore(targetDir, { importing: which !== "files" });
  if (which === "database" || which === "all") {
    const staging = await fs.mkdtemp(path.join(os.tmpdir(), "vch-restore-full-"));
    try {
      if (plan.sourceSchema !== undefined && plan.sourceSchema !== databaseTarget.schema) fail("Backup and target application schemas differ");
      const databaseDump = await extractDatabaseMember(archive, staging, databaseMember);
      // Everything that can fail without touching the live system runs first:
      // extract + vet the files, then the all-or-nothing database transaction.
      // Only after the database committed are the staged files copied in, so a
      // failing dump leaves both database and files exactly as they were.
      // Even a database-only import from a FULL archive must verify its key.
      // Extract only key material for that case, not the full file tree.
      const keyOnly = { ...plan, files: new Set([...ENV_MEMBERS, RECOVERY_KEY_MEMBER]), history: null };
      const stagedFiles = which === "all" || isComposeRestore()
        ? await stageFiles(archive, targetDir, staging, which === "all" ? plan : keyOnly, true) : null;
      await restoreDatabase(databaseDump, databaseTarget);
      if (which === "all" && stagedFiles) {
        try {
          // The database transaction proved nothing else was connected when it
          // started; prove it again before the file phase, which no table lock
          // protects.
          await assertPlatformServicesStopped(targetDir);
          await assertNoOtherDatabaseClients(databaseTarget);
          await applyStagedFiles(stagedFiles, targetDir);
        } catch (error) {
          fail(`PARTIAL RESTORE: the database was restored but copying files into ${targetDir} failed (${error instanceof Error ? error.message : String(error)}). Restore the pre-restore safety snapshot or re-run a files-only restore.`);
        }
      }
      await upgradeRestoredDatabase(databaseTarget);
    } finally {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  } else {
    await restoreFiles(archive, targetDir, databaseTarget, plan);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((error) => {
  console.error(`[restore] ${redactConnectionString(error instanceof Error ? error.message : String(error))}`);
  process.exitCode = 1;
});
