#!/usr/bin/env node
// node scripts/backfill-job-detail-links.mjs [--dry-run] [--batch-size 500]
import { parseArgs } from "node:util";
import { config as dotenv } from "dotenv";
import pg from "pg";
import { applicationSchema, resolveComposeDatabaseUrl } from "./lib/backup-common.mjs";

const details = [
  { table: "download_tasks", type: "download.execute", key: "taskId" },
  { table: "backup_records", type: "backup.create", key: "backupId" },
];

// Each statement commits one keyset page. Raw updates deliberately leave updatedAt
// alone: it fences retries and determines when legacy pauses and orphan leases expire.
async function linkDetails(client, { table, type, key }, batchSize, dryRun) {
  const totals = { linked: 0, skipped: 0, ambiguous: 0 };
  let cursor = null;
  const write = dryRun ? "SELECT id FROM eligible" : `
    UPDATE ${table} d SET "jobId" = e.executor
    FROM eligible e
    WHERE d.id = e.id AND d."jobId" IS NULL
      AND d."teamId" IS NOT DISTINCT FROM e."teamId"
    RETURNING d.id`;
  do {
    const { rows } = await client.query(`
      WITH page AS MATERIALIZED (
        SELECT id, "teamId", "createdAt" FROM ${table}
        WHERE "jobId" IS NULL AND ($1::text IS NULL OR id > $1)
        ORDER BY id LIMIT $2
      ), matches AS (
        SELECT p.id, p."teamId", count(j.id) AS n, min(j.id) AS executor
        FROM page p LEFT JOIN jobs j ON j.type = $3
          AND j."teamId" IS NOT DISTINCT FROM p."teamId"
          AND j."createdAt" >= p."createdAt"
          AND j.payload -> ($4::text) = to_jsonb(p.id)
        GROUP BY p.id, p."teamId"
      ), eligible AS (
        SELECT m.* FROM matches m JOIN jobs j ON j.id = m.executor
        WHERE m.n = 1
          AND NOT EXISTS (SELECT FROM download_tasks WHERE "jobId" = m.executor)
          AND NOT EXISTS (SELECT FROM backup_records WHERE "jobId" = m.executor)
        ${dryRun ? "" : "FOR KEY SHARE OF j"}
      ), changed AS (${write})
      SELECT m.id, m.n > 1 AS ambiguous, c.id IS NOT NULL AS linked
      FROM matches m LEFT JOIN changed c USING (id) ORDER BY m.id
    `, [cursor, batchSize, type, key]);
    for (const row of rows) {
      if (row.linked) totals.linked++;
      else if (row.ambiguous) totals.ambiguous++;
      else totals.skipped++;
    }
    cursor = rows.length === batchSize ? rows.at(-1).id : null;
  } while (cursor !== null);
  return totals;
}

async function fillBackupKinds(client, batchSize, dryRun) {
  let filled = 0;
  let cursor = null;
  const write = dryRun ? "SELECT id FROM page" : `
    UPDATE backup_records b SET "typeV2" = p.type::"BackupKind"
    FROM page p WHERE b.id = p.id AND b."typeV2" IS NULL AND b.type = p.type
    RETURNING b.id`;
  do {
    const { rows: [batch] } = await client.query(`
      WITH page AS MATERIALIZED (
        SELECT id, type FROM backup_records
        WHERE "typeV2" IS NULL AND type IN ('DATABASE', 'FILES', 'FULL')
          AND ($1::text IS NULL OR id > $1)
        ORDER BY id LIMIT $2
      ), changed AS (${write})
      SELECT max(id) AS cursor, count(*)::int AS scanned, (SELECT count(*)::int FROM changed) AS filled
      FROM page
    `, [cursor, batchSize]);
    filled += batch.filled;
    cursor = batch.scanned === batchSize ? batch.cursor : null;
  } while (cursor !== null);
  return filled;
}

async function main() {
  const { values } = parseArgs({ options: {
    "dry-run": { type: "boolean", default: false },
    "batch-size": { type: "string", default: "500" },
  } });
  const dryRun = values["dry-run"];
  const batchSize = Number(values["batch-size"]);
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 10_000) {
    throw new Error("--batch-size must be an integer between 1 and 10000");
  }
  dotenv({ path: [".env.runtime", ".env.local", ".env"], quiet: true });
  const connectionString = resolveComposeDatabaseUrl(process.env);
  if (!connectionString) throw new Error("DATABASE_URL is required");
  const schema = applicationSchema(process.env);
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query("SELECT pg_catalog.set_config('search_path', pg_catalog.format('pg_catalog, %I, pg_temp', $1::text), false)",
      [schema]);
    // Keep the same session across page commits. Closing the client releases
    // the schema-specific lock on success, failure or process termination.
    await client.query("SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtextextended($1, 0))",
      [`vcontrolhub:backfill-job-detail-links:${schema}`]);
    const report = { dryRun, batchSize };
    for (const detail of details) {
      report[detail.table] = await linkDetails(client, detail, batchSize, dryRun);
    }
    report.backup_records.typeV2 = await fillBackupKinds(client, batchSize, dryRun);
    console.log(JSON.stringify(report));
  } finally {
    await client.end();
  }
}

main().catch(error => {
  console.error("Job detail backfill failed:", error.message);
  process.exitCode = 1;
});
