import { Client } from "pg";
import bcrypt from "bcrypt";
import path from "node:path";
import { readdir, rm } from "node:fs/promises";

export const ISOLATED_E2E_USERNAME = "vcontrolhub_e2e";
export const ISOLATED_E2E_PASSWORD = "VControlHub-E2E-2026!";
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

/** The accounts crud-workflows creates (`qa_<timestamp>`); teardown removes these and no other `qa_…` name. */
export const QA_USERNAME_PATTERN = "^qa_[0-9]+$";

/**
 * Whether the suite's account may be created in this database. The account is an administrator whose password
 * is written in package.json, and teardown deletes rows by name pattern, so the database has to be one made for
 * tests. Loopback alone does not say that: an installation keeps its own database on loopback, with its
 * `.env.local` in the directory the suite is started from. The name must say it — "test" or "audit" in it, or
 * the CI database (`…_ci` while CI=true) — which is what the specs that write fixtures already ask for.
 */
export function isDedicatedE2eDatabase(connectionString: string, ci = process.env.CI === "true"): boolean {
	const url = new URL(connectionString);
	const loopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname.toLowerCase());
	const name = decodeURIComponent(url.pathname.replace(/^\//, ""));
	return loopback && (/audit|test/i.test(name) || (ci && /_ci$/.test(name)));
}

function localConnectionString() {
	loadOptionalEnvLocal();
	const connectionString = process.env.DATABASE_URL;
	if (!connectionString) throw new Error("DATABASE_URL is required for isolated E2E accounts");
	if (!isDedicatedE2eDatabase(connectionString)) {
		const name = decodeURIComponent(new URL(connectionString).pathname.replace(/^\//, ""));
		throw new Error(
			`Isolated E2E accounts need a loopback database made for tests: its name must contain "test" or "audit" (or end with _ci in CI). DATABASE_URL points at "${name}".`,
		);
	}
	return connectionString;
}

export async function createIsolatedE2eAccount() {
	if (process.env.E2E_ISOLATED_ACCOUNT !== "1") return;
	const client = new Client({ connectionString: localConnectionString() });
	await client.connect();
	try {
		const passwordHash = await bcrypt.hash(process.env.E2E_PASS ?? ISOLATED_E2E_PASSWORD, 10);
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
		await client.query(
			`INSERT INTO "User" (id, username, "displayName", "passwordHash", status, "mustChangePassword", "currentTeamId", "createdAt", "updatedAt")
			 VALUES ('e2e-isolated-account', $1, 'Isolated E2E', $2, 'ACTIVE', false, $3, NOW(), NOW())
			 ON CONFLICT (username) DO UPDATE SET "passwordHash" = EXCLUDED."passwordHash", status = 'ACTIVE',
			 "mustChangePassword" = false, "currentTeamId" = EXCLUDED."currentTeamId", "updatedAt" = NOW()`,
			[ISOLATED_E2E_USERNAME, passwordHash, teamId],
		);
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
			 VALUES ($1, 'E2E server storage', 'LOCAL', false, '/tmp/vcontrolhub-e2e-storage', $2, 'UNKNOWN', $3, NOW(), NOW())
			 ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, driver = EXCLUDED.driver,
			 "basePath" = EXCLUDED."basePath", "serverId" = EXCLUDED."serverId",
			 "teamId" = EXCLUDED."teamId", "updatedAt" = NOW()`,
			[ISOLATED_E2E_STORAGE_ID, ISOLATED_E2E_SERVER_ID, teamId],
		);
		await client.query("COMMIT");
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
	const client = new Client({ connectionString: localConnectionString() });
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

export async function removeIsolatedE2eAccount() {
	if (process.env.E2E_ISOLATED_ACCOUNT !== "1") return;
	const client = new Client({ connectionString: localConnectionString() });
	await client.connect();
	try {
		const localStorage = await client.query<{ basePath: string }>(
			`SELECT "basePath" FROM "StorageNode" WHERE id = 'node_local_default' AND driver = 'LOCAL'`,
		);
		await client.query("BEGIN");
		// Jobs and playbooks retain a nullable creator after user deletion. Remove
		// them first so failed E2E runs cannot accumulate orphaned operations.
		await client.query(
			`DELETE FROM jobs
			 WHERE "createdBy" IN (SELECT id FROM "User" WHERE username = $1)
			    OR ("createdBy" IS NULL AND title ~ '^Run playbook E2E-[0-9]+-dry-run$')`,
			[ISOLATED_E2E_USERNAME],
		);
		await client.query(
			`DELETE FROM playbooks
			 WHERE "createdById" IN (SELECT id FROM "User" WHERE username = $1)
			    OR ("createdById" IS NULL AND name ~ '^E2E-[0-9]+-dry-run$')`,
			[ISOLATED_E2E_USERNAME],
		);
		await client.query(
			`DELETE FROM share_links
			 WHERE path LIKE 'qa-files-%'
			    OR "createdBy" IN (SELECT id FROM "User" WHERE username = $1)`,
			[ISOLATED_E2E_USERNAME],
		);
		await client.query(
			`DELETE FROM audit_logs
			 WHERE "actorId" IN (SELECT id FROM "User" WHERE username = $1)
			    OR detail->>'relativePath' LIKE 'qa-files-%'`,
			[ISOLATED_E2E_USERNAME],
		);
		await client.query(`DELETE FROM media_items WHERE "relativePath" LIKE 'qa-media/%'`);
		await client.query(
			`DELETE FROM file_entries WHERE "relativePath" LIKE 'qa-media/%' OR "relativePath" LIKE 'qa-files-%'`,
		);
		await client.query(`DELETE FROM "User" WHERE username ~ $1`, [QA_USERNAME_PATTERN]);
		await client.query(`DELETE FROM "User" WHERE username = $1`, [ISOLATED_E2E_USERNAME]);
		// The isolated node's root is the storage root, so a media scan of it indexes every fixture under any
		// relative path. Media items keep their node (the foreign key restricts deletion), and the other rows a
		// spec leaves on it go with it rather than outliving it with no node.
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
				if (!entry.isDirectory() || !/^qa-files-\d+$/.test(entry.name)) continue;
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
