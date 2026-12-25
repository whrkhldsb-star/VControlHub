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

/** `app_test` is copied to `app_w3_test` for the third worker: still a disposable name. */
const copyName = (source: string, worker: string) => source.replace(/_test$/, `_w${worker}_test`);
const sourceName = (url: URL) => decodeURIComponent(url.pathname.slice(1));

/** A database cannot be copied or dropped over a connection to itself. */
async function asAdmin<T>(url: URL, work: (admin: Client) => Promise<T>): Promise<T> {
  const maintenance = new URL(url.href);
  maintenance.pathname = "/postgres";
  const admin = new Client({ connectionString: maintenance.href });
  await admin.connect();
  try {
    return await work(admin);
  } finally {
    await admin.end();
  }
}

/** Points the environment of this test file at its own copy. Runs in the worker, before the file is loaded. */
export async function takeOwnDatabase(file: string | undefined): Promise<void> {
  if (!enabled() || !file || !usesDatabase(file)) return;
  const url = assertDisposableTestDatabase();
  const source = sourceName(url);
  const own = copyName(source, process.env.VITEST_POOL_ID ?? "0");
  await asAdmin(url, async (admin) => {
    await admin.query(`DROP DATABASE IF EXISTS "${own}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${own}" TEMPLATE "${source}"`);
  });
  url.pathname = `/${own}`;
  process.env.DATABASE_URL = url.href;
  process.env.TEST_DATABASE_URL = url.href;
}

/** The rows in each table of the database the copies are made of; read once nobody else is connected to it. */
async function rowsInSource(): Promise<Map<string, number>> {
  const source = new Client({ connectionString: assertDisposableTestDatabase().href });
  await source.connect();
  try {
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
  }
}

/**
 * Called before the first file; what it returns ends the run. A file that leaves rows in the database the others are
 * copied from gives them rows they know nothing of, now and then, and they fail instead of it: the run names the tables.
 */
export async function guardSourceDatabase(): Promise<() => Promise<void>> {
  if (!enabled()) return async () => undefined;
  const before = await rowsInSource();
  return async () => {
    await dropOwnDatabases();
    const changed = [...await rowsInSource()].filter(([table, rows]) => rows !== (before.get(table) ?? 0)).map(([table]) => table);
    if (changed.length) {
      throw new Error(`A test left other rows in the database the others are copied from: ${changed.sort().join(", ")}. It starts for real what it should stand in for, or it uses PostgreSQL without naming RUN_DATABASE_INTEGRATION_TESTS.`);
    }
  };
}

/** Removes the copies once every worker has ended. */
async function dropOwnDatabases(): Promise<void> {
  const url = assertDisposableTestDatabase();
  await asAdmin(url, async (admin) => {
    const copies = copyName(sourceName(url), "[0-9]+").replaceAll(".", "\\.");
    const { rows } = await admin.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname ~ $1", [`^${copies}$`]);
    for (const { datname } of rows) await admin.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
  });
}
