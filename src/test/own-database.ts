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

/** Removes the copies once every worker has ended. */
export async function dropOwnDatabases(): Promise<void> {
	if (!enabled()) return;
	const url = assertDisposableTestDatabase();
	await asAdmin(url, async (admin) => {
		const copies = copyName(sourceName(url), "[0-9]+").replaceAll(".", "\\.");
		const { rows } = await admin.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname ~ $1", [`^${copies}$`]);
		for (const { datname } of rows) await admin.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
	});
}
