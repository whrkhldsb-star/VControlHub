/**
 * The release step that seals every stored secret an older release left in another form (scripts/lib/stored-secrets.ts).
 * scripts/release-migrate.mjs runs it after `prisma migrate deploy`, under the release migration lock, with the
 * installation's environment: dist/seal-stored-secrets.js in a built release, this file through tsx in a source tree.
 * It exits non-zero, naming what stopped it, when a stored secret does not open with ENCRYPTION_KEY.
 *
 * With --pending it only reads: it exits with PENDING_EXIT_CODE when stored secrets wait to be sealed and 0 when none
 * do, so the release migration can snapshot a database that has no migration to apply before the step rewrites it.
 */
import { Client } from "pg";

import { resolveDatabaseConnectionString } from "@/lib/config/connection-string";
import { parseDatabaseSchema } from "@/lib/db/pg-adapter";

import { pendingStoredSecrets, rotateStoredSecrets, sealStoredSecrets } from "./lib/stored-secrets";

/** SEAL_PENDING_EXIT_CODE in scripts/release-migrate.mjs, which reads it. */
const PENDING_EXIT_CODE = 3;

const log = (line: string) => console.log(`[seal-stored-secrets] ${line}`);

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--pending" && args[0] !== "--rotate")) throw new Error(`unknown arguments: ${args.join(" ")}`);
  const connectionString = resolveDatabaseConnectionString(process.env.DATABASE_URL);
  if (!connectionString) throw new Error("DATABASE_URL is required");
  const schema = parseDatabaseSchema(connectionString);
  const client = new Client({ connectionString, connectionTimeoutMillis: 15_000 });
  await client.connect();
  try {
    await client.query(`SET search_path TO "${schema.replaceAll('"', '""')}"`);
    if (args[0] === "--pending") {
      const pending = await pendingStoredSecrets(client);
      log(pending ? `${pending} stored secret(s) wait to be sealed` : "every stored secret is already sealed");
      if (pending) process.exitCode = PENDING_EXIT_CODE;
      return;
    }
    if (args[0] === "--rotate") await rotateStoredSecrets(client, log);
    else await sealStoredSecrets(client, log);
  } finally {
    await client.end().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  console.error(`[seal-stored-secrets] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
