import path from "node:path";
import { realpath } from "node:fs/promises";
import { prisma } from "../../src/lib/db";
import { isDedicatedE2eDatabase } from "./isolated-account";

export function childPath(root: string, ...parts: string[]) {
	const target = path.resolve(root, ...parts);
	const relative = path.relative(path.resolve(root), target);
	if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw Error("Path outside fixture root");
	return target;
}

export async function requireTestDatabase() {
	const dsn = process.env.DATABASE_URL;
	if (!dsn || !isDedicatedE2eDatabase(dsn) || process.env.E2E_ISOLATED_ACCOUNT !== "1") throw Error("Isolated loopback E2E database required");
	const url = new URL(dsn);
	const [server] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
	if (server?.db !== decodeURIComponent(url.pathname.slice(1)) || server.port !== Number(url.port || 5432)) throw Error("E2E database identity mismatch");
	return { server, url };
}

/** The local journeys also write files, run pg_dump and temporarily change platform settings. */
export async function privateRoots(baseURL: string | undefined) {
	const { server, url } = await requireTestDatabase();
	if (!/_test$/.test(server.db) || process.env.TEST_DATABASE_URL !== url.href || String(server.port) !== process.env.PGPORT
		|| !baseURL || baseURL !== process.env.APP_BASE_URL || new URL(baseURL).hostname !== url.hostname
		|| !process.env.T4_DATA || !process.env.APP_DIR) throw Error("Private app, PG port, *_test DB and T4_DATA must agree");
	const data = await realpath(process.env.T4_DATA);
	const app = await realpath(process.env.APP_DIR);
	const root = path.dirname(data);
	const [cluster] = await prisma.$queryRaw<{ dir: string }[]>`SELECT current_setting('data_directory') AS dir`;
	if (!cluster || path.relative(path.dirname(app), root) || !path.relative(app, data) || path.relative(await realpath(cluster.dir), path.join(root, "pgdata"))) throw Error("App, data and PostgreSQL must belong to the same private run");
	const managed = async (key: string) => {
		if (!process.env[key]) throw Error(`Missing ${key}`);
		const dir = await realpath(process.env[key]!);
		return childPath(data, path.relative(data, dir));
	};
	return { storage: await managed("STORAGE_ROOT"), images: await managed("IMAGE_UPLOAD_DIR"), versions: await managed("FILE_VERSION_DIR"), backups: await managed("BACKUP_DIR") };
}
