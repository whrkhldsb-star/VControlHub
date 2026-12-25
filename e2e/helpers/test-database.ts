import path from "node:path";
import { mkdir, realpath } from "node:fs/promises";
import { prisma } from "../../src/lib/db";
import { isolatedConnectionString } from "./isolated-account";

export function childPath(root: string, ...parts: string[]) {
  const target = path.resolve(root, ...parts);
  const relative = path.relative(path.resolve(root), target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw Error("Path outside fixture root");
  return target;
}

export async function requireTestDatabase() {
  const url = new URL(isolatedConnectionString());
  const [server] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  if (server?.db !== decodeURIComponent(url.pathname.slice(1)) || server.port !== Number(url.port || 5432)) throw Error("E2E database identity mismatch");
  return { server, url };
}

/**
 * The journeys also write files, run pg_dump and change platform settings for a while: only against a disposable
 * database. The app and the tests share these directories, so both get them from the environment.
 */
export async function privateRoots() {
  const { server } = await requireTestDatabase();
  if (!/_test$/.test(server.db)) throw Error("The journeys need a disposable *_test database");
  const managed = async (key: string) => {
    const dir = process.env[key];
    if (!dir) throw Error(`Set ${key} for the app and the tests alike`);
    await mkdir(dir, { recursive: true });
    return realpath(dir);
  };
  return { storage: await managed("STORAGE_ROOT"), images: await managed("IMAGE_UPLOAD_DIR"), versions: await managed("FILE_VERSION_DIR"), backups: await managed("BACKUP_DIR") };
}
