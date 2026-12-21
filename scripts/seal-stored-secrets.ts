/**
 * The release step that seals every stored secret an older release left in another form (scripts/lib/stored-secrets.ts).
 * scripts/release-migrate.mjs runs it after `prisma migrate deploy`, under the release migration lock, with the
 * installation's environment: dist/seal-stored-secrets.js in a built release, this file through tsx in a source tree.
 * It exits non-zero, naming what stopped it, when a stored secret does not open with ENCRYPTION_KEY.
 */
import { Client } from "pg";

import { resolveDatabaseConnectionString } from "@/lib/config/connection-string";
import { parseDatabaseSchema } from "@/lib/db/pg-adapter";

import { sealStoredSecrets } from "./lib/stored-secrets";

const log = (line: string) => console.log(`[seal-stored-secrets] ${line}`);

async function main() {
	const connectionString = resolveDatabaseConnectionString(process.env.DATABASE_URL);
	if (!connectionString) throw new Error("DATABASE_URL is required");
	const schema = parseDatabaseSchema(connectionString);
	const client = new Client({ connectionString, connectionTimeoutMillis: 15_000 });
	await client.connect();
	try {
		await client.query(`SET search_path TO "${schema.replaceAll('"', '""')}"`);
		await sealStoredSecrets(client, log);
	} finally {
		await client.end().catch(() => undefined);
	}
}

main().catch((error: unknown) => {
	console.error(`[seal-stored-secrets] ${error instanceof Error ? error.message : String(error)}`);
	process.exitCode = 1;
});
