import { Client } from "pg";
import bcrypt from "bcrypt";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { readdir, rm } from "node:fs/promises";

export const ISOLATED_E2E_USERNAME = "vcontrolhub_e2e";
export const ISOLATED_E2E_SERVER_ID = "e2e-isolated-server";
export const ISOLATED_E2E_STORAGE_ID = "e2e-isolated-storage";

function loadOptionalEnvLocal() {
  // CI injects DATABASE_URL via the workflow; local runs use .env.local.
  // Node's loadEnvFile throws ENOENT when the file is missing — swallow that only.
  try {
    process.loadEnvFile(`${process.cwd()}/.env.local`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw error;
  }
}

/** Retries create fresh names. Only this run's fixtures belong to its teardown. */
export function fixtureNames(run = process.env.E2E_FIXTURE_RUN ?? randomBytes(6).toString("hex")) {
  if (!/^[a-f0-9]{12}$/.test(run)) throw new Error("Invalid E2E fixture run");
  const files = `qa-files-${run}-`;
  const media = `qa-media-${run}`;
  const user = `qa_${run}_`;
  const folderPattern = `(${files}[0-9]+|${media})`;
  return {
    files, media, user,
    usernamePattern: `^${user}[0-9]+$`,
    pathPattern: `^${folderPattern}(/|$)`,
    directory: new RegExp(`^${folderPattern}$`),
  };
}

/**
 * The suite creates an administrator and deletes fixtures by name. A local
 * installation can also be on loopback, so require a separate test/audit
 * marker in the database name (e.g. "latest" is an ordinary database).
 */
export function isDedicatedE2eDatabase(connectionString: string, ci = process.env.CI === "true"): boolean {
  try {
    const url = new URL(connectionString);
    if (!["postgres:", "postgresql:"].includes(url.protocol)) return false;
    const host = url.hostname.toLowerCase();
    if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) return false;
    const name = decodeURIComponent(url.pathname.slice(1));
    if (!/^[a-z0-9_-]{1,63}$/i.test(name)) return false;
    if (!/(^|[_-])(test|audit)([_-]|$)/i.test(name) && !(ci && /_ci$/.test(name))) return false;
    // pg accepts endpoint overrides in the query string. Keep every consumer
    // (including Prisma and fixtures that inspect the URL) on the same target.
    for (const key of url.searchParams.keys()) {
      if (/^(host|hostaddr|port|db|dbname|database|connectionstring|service)$/i.test(key)) return false;
    }
    const client = new Client({ connectionString });
    return client.host.toLowerCase() === host && client.database === name && client.port === Number(url.port || 5432);
  } catch {
    return false;
  }
}

export function isolatedConnectionString() {
  if (process.env.E2E_ISOLATED_ACCOUNT !== "1") throw new Error("Isolated E2E account required");
  loadOptionalEnvLocal();
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required for isolated E2E accounts");
  if (!isDedicatedE2eDatabase(connectionString)) {
    throw new Error("Isolated E2E accounts require a loopback PostgreSQL database with a separate test or audit name segment (or a _ci suffix in CI)");
  }
  return connectionString;
}

export async function createIsolatedE2eAccount(storage: string) {
  const connectionString = isolatedConnectionString();
  const client = new Client({ connectionString });
  await client.connect();
  try {
    // Playwright propagates global setup's environment to the test workers.
    process.env.E2E_PASS ||= randomBytes(24).toString("hex");
    const passwordHash = await bcrypt.hash(process.env.E2E_PASS, 10);
    await client.query("BEGIN");
    const workspace = await client.query<{ id: string }>(
      `SELECT t.id
       FROM teams t
       LEFT JOIN "StorageNode" sn
         ON sn."teamId" = t.id AND sn.id = 'node_local_default'
       WHERE t."deletedAt" IS NULL
       ORDER BY (sn.id IS NOT NULL) DESC, t."createdAt" ASC
       LIMIT 1`,
    );
    const teamId = workspace.rows[0]?.id;
    if (!teamId) {
      throw new Error("A seeded customer is required for isolated E2E accounts");
    }
    const account = await client.query(
      `INSERT INTO "User" (id, username, "displayName", "passwordHash", status, "mustChangePassword", "currentTeamId", "createdAt", "updatedAt")
       VALUES ('e2e-isolated-account', $1, 'Isolated E2E', $2, 'ACTIVE', false, $3, NOW(), NOW())
       ON CONFLICT (username) DO UPDATE SET "passwordHash" = EXCLUDED."passwordHash", status = 'ACTIVE',
       "mustChangePassword" = false, "currentTeamId" = EXCLUDED."currentTeamId", "updatedAt" = NOW()
       WHERE "User".id = EXCLUDED.id`,
      [ISOLATED_E2E_USERNAME, passwordHash, teamId],
    );
    if (account.rowCount !== 1) throw new Error("The E2E username belongs to an unrelated account");
    await client.query(
      `INSERT INTO "UserRole" ("userId", "roleId", "assignedAt")
       SELECT u.id, r.id, NOW() FROM "User" u CROSS JOIN "Role" r
       WHERE u.username = $1 AND r.key = 'admin'
       ON CONFLICT ("userId", "roleId") DO NOTHING`,
      [ISOLATED_E2E_USERNAME],
    );
    await client.query(
      `INSERT INTO servers (id, name, host, port, username, password, tags, enabled, "connectionType", "teamId", "createdAt", "updatedAt")
       VALUES ($1, 'E2E unreachable VPS', '192.0.2.1', 22, 'root', 'e2e-not-used', ARRAY['e2e']::text[], true, 'PASSWORD', $2, NOW(), NOW())
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, host = EXCLUDED.host, port = EXCLUDED.port,
       username = EXCLUDED.username, password = EXCLUDED.password, "sshKeyId" = NULL,
       tags = EXCLUDED.tags, enabled = true, "connectionType" = EXCLUDED."connectionType",
       "teamId" = EXCLUDED."teamId", "updatedAt" = NOW()`,
      [ISOLATED_E2E_SERVER_ID, teamId],
    );
    await client.query(
      `INSERT INTO "StorageNode" (id, name, driver, "isDefault", "basePath", "serverId", "healthStatus", "teamId", "createdAt", "updatedAt")
       VALUES ($1, 'E2E server storage', 'LOCAL', false, $4, $2, 'UNKNOWN', $3, NOW(), NOW())
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, driver = EXCLUDED.driver,
       "basePath" = EXCLUDED."basePath", "serverId" = EXCLUDED."serverId",
       "teamId" = EXCLUDED."teamId", "updatedAt" = NOW()`,
      [ISOLATED_E2E_STORAGE_ID, ISOLATED_E2E_SERVER_ID, teamId, storage],
    );
    await client.query("COMMIT");
    process.env.E2E_FIXTURE_RUN = randomBytes(6).toString("hex");
    const names = fixtureNames();
    return () => removeIsolatedE2eAccount(connectionString, storage, names);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

/**
 * Point the isolated account back at a customer. Specs that select and then
 * delete a customer leave the shared account in "all customers"; restoring
 * through the API needs a live browser context, which is already gone when
 * the spec timed out, so this writes the column directly. With no customer
 * to go back to (a previous broken run already leaked), the seeded default
 * customer is used, the same one createIsolatedE2eAccount starts from.
 */
export async function restoreIsolatedAccountCustomer(teamId: string | null) {
  if (process.env.E2E_ISOLATED_ACCOUNT !== "1") return false;
  const client = new Client({ connectionString: isolatedConnectionString() });
  await client.connect();
  try {
    let target = teamId;
    if (!target) {
      const workspace = await client.query<{ id: string }>(
        `SELECT t.id
         FROM teams t
         LEFT JOIN "StorageNode" sn
           ON sn."teamId" = t.id AND sn.id = 'node_local_default'
         WHERE t."deletedAt" IS NULL
         ORDER BY (sn.id IS NOT NULL) DESC, t."createdAt" ASC
         LIMIT 1`,
      );
      target = workspace.rows[0]?.id ?? null;
    }
    if (!target) return false;
    await client.query(`UPDATE "User" SET "currentTeamId" = $1, "updatedAt" = NOW() WHERE username = $2`, [target, ISOLATED_E2E_USERNAME]);
    return true;
  } finally {
    await client.end();
  }
}

async function removeIsolatedE2eAccount(connectionString: string, storage: string, names: ReturnType<typeof fixtureNames>) {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query("BEGIN");
    // A second run may have replaced the shared fixture since setup.
    const owned = await client.query(
      `SELECT sn.id FROM "StorageNode" sn CROSS JOIN "User" u
       WHERE sn.id = $1 AND sn."basePath" = $2
         AND u.id = 'e2e-isolated-account' AND u.username = $3 FOR UPDATE`,
      [ISOLATED_E2E_STORAGE_ID, storage, ISOLATED_E2E_USERNAME],
    );
    if (owned.rowCount !== 1) throw new Error("E2E storage fixture ownership changed before teardown");
    const localStorage = await client.query<{ basePath: string }>(
      `SELECT "basePath" FROM "StorageNode" WHERE id = 'node_local_default' AND driver = 'LOCAL'`,
    );
    // Jobs and playbooks retain a nullable creator after user deletion. Remove
    // them first so failed E2E runs cannot accumulate orphaned operations.
    await client.query(
      `DELETE FROM jobs WHERE "createdBy" IN (SELECT id FROM "User" WHERE username = $1)`,
      [ISOLATED_E2E_USERNAME],
    );
    await client.query(
      `DELETE FROM playbooks WHERE "createdById" IN (SELECT id FROM "User" WHERE username = $1)`,
      [ISOLATED_E2E_USERNAME],
    );
    await client.query(
      `DELETE FROM share_links
       WHERE ("storageNodeId" = 'node_local_default' AND path ~ $2)
          OR "createdBy" IN (SELECT id FROM "User" WHERE username = $1)`,
      [ISOLATED_E2E_USERNAME, names.pathPattern],
    );
    await client.query(
      `DELETE FROM audit_logs
       WHERE "actorId" IN (SELECT id FROM "User" WHERE username = $1)
          OR detail->>'relativePath' ~ $2`,
      [ISOLATED_E2E_USERNAME, names.pathPattern],
    );
    for (const table of ["media_items", "file_entries"]) {
      await client.query(`DELETE FROM ${table} WHERE "storageNodeId" = 'node_local_default' AND "relativePath" ~ $1`, [names.pathPattern]);
    }
    await client.query(`DELETE FROM "User" WHERE username ~ $1`, [names.usernamePattern]);
    await client.query(`DELETE FROM "User" WHERE username = $1`, [ISOLATED_E2E_USERNAME]);
    // Media items keep their node (the foreign key restricts deletion).
    for (const table of ["media_items", "media_upload_sessions", "image_uploads", "file_entries", "share_links"]) {
      await client.query(`DELETE FROM ${table} WHERE "storageNodeId" = $1`, [ISOLATED_E2E_STORAGE_ID]);
    }
    await client.query(`DELETE FROM "StorageNode" WHERE id = $1`, [ISOLATED_E2E_STORAGE_ID]);
    await client.query(`DELETE FROM servers WHERE id = $1`, [ISOLATED_E2E_SERVER_ID]);
    await client.query("COMMIT");

    const basePath = localStorage.rows[0]?.basePath;
    if (basePath) {
      const resolvedBase = path.resolve(basePath);
      const entries = await readdir(resolvedBase, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || !names.directory.test(entry.name)) continue;
        const target = path.resolve(resolvedBase, entry.name);
        if (path.dirname(target) !== resolvedBase) continue;
        await rm(target, { recursive: true, force: true });
      }
    }
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}
