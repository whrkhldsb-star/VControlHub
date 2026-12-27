/** Rehearse the offline restore in a private tree and a newly created database. */
import { randomBytes, createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { applicationSchema, readEnvFile, resolveComposeDatabaseUrl, runBinary, runtimeOs } from "./backup-common.mjs";

export function drillConnection(env) {
  const raw = env.BACKUP_DRILL_DATABASE_URL;
  if (!raw || !URL.canParse(raw)) throw new Error("Set BACKUP_DRILL_DATABASE_URL to a dedicated maintenance database");
  const url = new URL(raw);
  const live = resolveComposeDatabaseUrl(env);
  // Only a maintenance connection. A client-specific host, dbname or service
  // override could make pg, Prisma and psql operate on different databases.
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || !url.username ||
      url.pathname !== "/postgres" || url.hash || [...url.searchParams.keys()].some(key => key !== "sslmode") ||
      (live && decodeURIComponent(new URL(live).username) === decodeURIComponent(url.username))) {
    throw new Error("Use a dedicated drill login on /postgres with only sslmode as a query option");
  }
  return url;
}

async function withClient(url, work) {
  const client = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 15_000, statement_timeout: 60_000 });
  // An idle disconnect during import must reach the cleanup path, not crash the worker.
  client.on("error", () => {});
  try {
    await client.connect();
    return await work(client);
  } finally {
    await client.end();
  }
}

async function withDatabase(maintenance, schema, work) {
  const name = "vch_drill_" + randomBytes(16).toString("hex");
  const target = new URL(maintenance);
  target.pathname = "/" + name;
  target.searchParams.set("schema", schema);
  const legacyCustomSchema = await withClient(maintenance, async client => {
    const { rows: [role] } = await client.query(
      "SELECT rolcreatedb AND NOT rolsuper AND NOT rolcreaterole AS allowed, current_setting('server_version_num')::int AS version FROM pg_roles WHERE rolname = current_user"
    );
    if (!role?.allowed) throw new Error("The drill role needs CREATEDB without superuser or CREATEROLE");
    // Before PostgreSQL 15 the database owner did not own public. A dedicated
    // instance can revoke public CREATE in template1 for custom-schema drills.
    const legacy = role.version < 150000 && schema !== "public";
    await client.query("CREATE DATABASE " + name + " TEMPLATE " + (legacy ? "template1" : "template0"));
    return legacy;
  });
  try {
    await withClient(target, async client => {
      await client.query("REVOKE CONNECT ON DATABASE " + name + " FROM PUBLIC");
      // A database owner's writable public schema would violate the restore's
      // sibling-schema check for a non-public backup. Only this empty DB is ours.
      if (legacyCustomSchema) {
        const { rows } = await client.query("SELECT FROM pg_namespace WHERE nspname='public' AND has_schema_privilege(oid, 'CREATE')");
        if (rows.length) throw new Error("For a custom schema on PostgreSQL 14, revoke public CREATE in the drill instance's template1");
      } else if (schema !== "public") {
        await client.query("DROP SCHEMA public");
      }
    });
    return await work(target);
  } finally {
    // Reconnect even when an idle timeout closed the first session. Never
    // remove a name supplied by an operator or a failed CREATE.
    try {
      await withClient(maintenance, client => client.query("DROP DATABASE " + name + " WITH (FORCE)"));
    } catch {
      throw new Error("Drill cleanup failed. Remove temporary database " + name);
    }
  }
}

async function fileDigest(file, signal) {
  const sum = createHash("sha256");
  for await (const chunk of createReadStream(file, { signal })) sum.update(chunk);
  return sum.digest("hex");
}

async function verifyHistory(client, root, signal) {
  let last = "";
  let count = 0;
  for (;;) {
    signal.throwIfAborted();
    const { rows } = await client.query(
      'SELECT id, "blobRelativePath", "checksumSha256" FROM file_versions WHERE id > $1 ORDER BY id LIMIT 200', [last]
    );
    if (!rows.length) return count;
    for (const row of rows) {
      const parts = row.blobRelativePath.split("/");
      if (parts.some(part => !part || part === "." || part === ".." || /[\\:\0]/.test(part))) {
        throw new Error("Invalid file history path");
      }
      if (await fileDigest(path.join(root, ...parts), signal) !== row.checksumSha256) throw new Error("File history checksum mismatch");
      last = row.id;
      count++;
    }
  }
}

class DrillFailure extends Error {}

async function verifyBusinessData(target, schema, history, signal, migrated) {
  return withClient(target, async client => {
    await client.query('SET search_path TO "' + schema.replaceAll('"', '""') + '", pg_catalog');
    const usable = migrated ? ` AND (u.status='ACTIVE' OR (u.status='PENDING_PASSWORD_RESET' AND u."mustChangePassword"))
        AND u."passwordHash" NOT IN ('', 'DISABLED_IMPORT_RESET')
        AND (NOT u."twoFactorEnabled" OR NULLIF(u."twoFactorSecret", '') IS NOT NULL)
        AND NOT EXISTS (SELECT FROM team_members member WHERE member."userId"=u.id)` : "";
    const { rows: [counts] } = await client.query(
      'SELECT (SELECT count(*) FROM "User") AS users, (SELECT count(*) FROM servers) AS servers, ' +
      '(SELECT count(*) FROM "StorageNode") AS storage, ' +
      '(SELECT count(*) FROM "UserRole" ur JOIN "User" u ON u.id=ur."userId" ' +
      'JOIN "Role" r ON r.id=ur."roleId" WHERE r.key=$1' + usable + ') AS admins', ["admin"]
    );
    if (!Number(counts.admins)) throw new DrillFailure("No usable platform administrator in the restored database");
    return { ...counts, ...(history && { versions: await verifyHistory(client, history, signal) }) };
  });
}

// Start the same offline restore and release migration as an operator. Source
// programs and migrations always come from the installed release, never the tar.
async function restoreInto({ appDir, archive, type, target, temp, env, signal, checksum }) {
  const root = path.join(temp, "installation");
  const history = path.join(temp, "history");
  const copy = path.join(temp, type === "FULL" ? "full.tar.gz" : "database.sql.gz");
  await fs.cp(path.join(appDir, "prisma", "migrations"), path.join(root, "prisma", "migrations"), { recursive: true });
  await fs.copyFile(archive, copy);
  if (await fileDigest(copy, signal) !== checksum) throw new Error("Backup changed during staging");
  await fs.writeFile(path.join(root, ".env.local"), "", { mode: 0o600 });
  const child = {
    ...Object.fromEntries(Object.entries(env).filter(([key]) =>
      /^(PATH|SYSTEMROOT|WINDIR|PATHEXT|COMSPEC|PROGRAMFILES|PG_INSTALL_DIR|ENCRYPTION_KEY|ADMIN_INITIAL_PASSWORD|NODE_ENV)$/i.test(key))),
    APP_DIR: root, FILE_VERSION_DIR: history, DATABASE_URL: target.href,
    // The release's dotenv files must not supply a second key that the backup does not carry.
    ENCRYPTION_KEY_PREVIOUS: "",
    CONFIRM_RESTORE: "1", VCONTROLHUB_SERVICE_UNITS: "none", DEPLOY_LOCK: path.join(temp, "deploy.lock"),
    TMPDIR: temp, TEMP: temp, TMP: temp,
  };
  const restore = path.join(appDir, "scripts", "restore.mjs");
  const args = type === "FULL" ? ["full", copy, "all", root] : ["database", copy, root];
  signal.throwIfAborted();
  await runBinary(process.execPath, [restore, ...args], { cwd: root, env: child, signal });
  // Check ownership before the seed can create a replacement administrator.
  await verifyBusinessData(target, applicationSchema(child), null, signal, false);
  const key = (await readEnvFile(path.join(root, ".env.local")))?.ENCRYPTION_KEY;
  if (key) child.ENCRYPTION_KEY = key;
  signal.throwIfAborted();
  await runBinary(process.execPath, [path.join(appDir, "scripts", "release-migrate.mjs"), "--seed", "--verify-restored-secrets"], {
    cwd: appDir, env: child, signal,
  });
  signal.throwIfAborted();
  return verifyBusinessData(target, applicationSchema(child), type === "FULL" ? history : null, signal, true);
}

/** @param {{type:string, archive:string, appDir:string, checksum:string, env?:NodeJS.ProcessEnv, signal?:AbortSignal, timeoutMs?:number}} options */
export async function rehearseRestore({ type, archive, appDir, checksum, env = process.env, signal: lease, timeoutMs = 7_200_000 }) {
  if (type !== "FULL" && type !== "DATABASE") throw new Error("Restore drill requires a database backup");
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = lease ? AbortSignal.any([lease, timeout]) : timeout;
  signal.throwIfAborted();
  const temp = await fs.mkdtemp(path.join(runtimeOs().tmpdir(), "vch-rehearsal-"));
  try {
    return await withDatabase(drillConnection(env), applicationSchema(env), async target => {
      try {
        return await restoreInto({ appDir, archive, type, target, temp, env, signal, checksum });
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof DrillFailure) throw error;
        // PostgreSQL and individual migration errors may include row values.
        throw new Error("Isolated restore, release migration or business data verification failed");
      }
    });
  } finally {
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
