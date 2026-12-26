/**
 * Gives every test file that uses PostgreSQL a database of its own: a copy of the migrated database `DATABASE_URL`
 * names, made before the file loads. The next file of the same worker gets a fresh copy.
 *
 * All files used to share the one database. A suite that counts a whole table met the rows another file was writing at
 * that moment, two suites waited for each other's locks, and the only remedy was to run them one after the other.
 */
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { assertDisposableTestDatabase } from "./assert-test-db";

const enabled = () => process.env.RUN_DATABASE_INTEGRATION_TESTS === "1";

/** Every such file guards itself with this variable (`describe.skipIf`). */
function usesDatabase(file: string): boolean {
  return readFileSync(file, "utf8").includes("RUN_DATABASE_INTEGRATION_TESTS");
}

export type DatabaseRun = { source: string; prefix: string };

function databaseUrl(url: URL, name: string) {
  const target = new URL(url.href);
  if (target.protocol === "socket:") target.searchParams.set("db", name);
  else target.pathname = `/${name}`;
  return target.href;
}

/** A database cannot be copied or dropped over a connection to itself. */
async function connectAdmin(url: URL) {
  const admin = new Client({ connectionString: databaseUrl(url, "postgres") });
  await admin.connect();
  return admin;
}

/** Pool numbers repeat in every Vitest process. Hold a slot on the maintenance connection for the whole run.
 * A crash frees its slot, so the next holder can reclaim the abandoned copies. Slot zero guards the template. */
async function reserveRun(admin: Client, source: string): Promise<DatabaseRun> {
  for (let slot = 1; ; slot++) {
    const { rows: [database] } = await admin.query<{ oid: number; acquired: boolean }>(
      "SELECT oid, pg_try_advisory_lock(hashtext(datname), $2) AS acquired FROM pg_database WHERE datname = $1",
      [source, slot],
    );
    if (!database) throw new Error(`Missing test database: ${source}`);
    // The OID keeps the whole name below 63 bytes even when the template itself is 63 bytes long.
    const prefix = `vch_vitest_${database.oid}_r${slot}_w`;
    if (database.acquired && !source.startsWith(prefix)) return { source, prefix };
  }
}

/** Points the environment of this test file at its own copy. Runs in the worker, before the file is loaded. */
export async function takeOwnDatabase(file: string | undefined, run: DatabaseRun | undefined): Promise<void> {
  if (!enabled() || !file || !usesDatabase(file)) return;
  const worker = process.env.VITEST_POOL_ID;
  if (!run || !worker || !/^[1-9][0-9]{0,9}$/.test(worker)) throw new Error("Missing Vitest database run or worker");
  const url = assertDisposableTestDatabase();
  const own = `${run.prefix}${worker}_test`;
  const admin = await connectAdmin(url);
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${own}" WITH (FORCE)`);
    // Parallel copies are allowed, but no connection may be open on the template during CREATE DATABASE.
    await admin.query("SELECT pg_advisory_lock_shared(hashtext($1), 0)", [run.source]);
    await admin.query(`CREATE DATABASE "${own}" TEMPLATE "${run.source}"`);
  } finally {
    await admin.end();
  }
  process.env.DATABASE_URL = databaseUrl(url, own);
  process.env.TEST_DATABASE_URL = process.env.DATABASE_URL;
}

/** The rows in each table of the database the copies are made of; read once nobody else is connected to it. */
async function rowsInSource(admin: Client, url: URL, run: DatabaseRun): Promise<Map<string, number>> {
  await admin.query("SELECT pg_advisory_lock(hashtext($1), 0)", [run.source]);
  const source = new Client({ connectionString: url.href });
  try {
    await source.connect();
    // The sessions of the last tests may still be ending.
    for (let tries = 0; tries < 50; tries++) {
      const { rows: [others] } = await source.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()");
      if (!others?.n) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const { rows } = await source.query<{ table: string; rows: string }>(`SELECT relname AS "table",
      (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I', schemaname, relname), false, true, '')))[1]::text AS rows
      FROM pg_stat_user_tables`);
    return new Map(rows.map((entry) => [entry.table, Number(entry.rows)]));
  } finally {
    await source.end();
    await admin.query("SELECT pg_advisory_unlock(hashtext($1), 0)", [run.source]);
  }
}

/**
 * Called before the first file; what it returns ends the run. A file that leaves rows in the database the others are
 * copied from gives them rows they know nothing of, now and then, and they fail instead of it: the run names the tables.
 */
export async function guardSourceDatabase() {
  if (!enabled()) return;
  const url = assertDisposableTestDatabase();
  const admin = await connectAdmin(url);
  try {
    const run = await reserveRun(admin, new Client({ connectionString: url.href }).database!);
    await dropOwnDatabases(admin, run);
    const before = await rowsInSource(admin, url, run);
    async function finish() {
      try {
        await dropOwnDatabases(admin, run);
        const after = await rowsInSource(admin, url, run);
        const changed = [...after].filter(([table, rows]) => rows !== (before.get(table) ?? 0)).map(([table]) => table);
        if (changed.length) {
          throw new Error(`A test left other rows in the database the others are copied from: ${changed.sort().join(", ")}. It starts for real what it should stand in for, or it uses PostgreSQL without naming RUN_DATABASE_INTEGRATION_TESTS.`);
        }
      } finally {
        await admin.end();
      }
    }
    return { run, finish };
  } catch (error) {
    await admin.end();
    throw error;
  }
}

/** Reclaim only this slot's copies, never another process's or an earlier naming convention's. */
async function dropOwnDatabases(admin: Client, run: DatabaseRun): Promise<void> {
  const pattern = `^${run.prefix}[1-9][0-9]{0,9}_test$`;
  const { rows } = await admin.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname ~ $1", [pattern]);
  for (const { datname } of rows) await admin.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
}
