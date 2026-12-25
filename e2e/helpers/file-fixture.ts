import path from "node:path";
import { mkdirSync } from "node:fs";
import { realpath, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { prisma } from "../../src/lib/db";
import { fileVersionDir } from "../../src/lib/runtime/data-dirs";
import { childPath, requireTestDatabase } from "./test-database";

/**
 * The seeded node's root, `<STORAGE_ROOT>/teams/<customer>`. Nothing creates it until the first upload, so a fresh
 * database has no directory yet: it is created once its path is confirmed to be exactly that one, and confirmed
 * again after links are resolved.
 */
async function seededTeamRoot(node: { basePath: string; teamId: string | null }) {
  const storageRoot = process.env.STORAGE_ROOT;
  if (!storageRoot || !node.teamId || !/^[A-Za-z0-9_-]+$/.test(node.teamId)) throw Error("Unexpected seeded storage root");
  const expected = path.join(path.resolve(storageRoot), "teams", node.teamId);
  if (path.resolve(node.basePath) !== expected) throw Error("Unexpected seeded storage root");
  mkdirSync(expected, { recursive: true });
  const [root, storage] = await Promise.all([realpath(expected), realpath(storageRoot)]);
  if (root !== path.join(storage, "teams", node.teamId)) throw Error("Unexpected seeded storage root");
  return root;
}

/** FileEntry keeps the original path even in the recycle bin. The UUID directory is exclusively ours. */
export async function withFileFixture(kind: "queue" | "enhanced", run: (name: string) => Promise<void>) {
  await requireTestDatabase();
  const name = `qa-${kind}-${randomUUID()}${kind === "queue" ? ".bin" : ""}`;
  const storageNodeId = "node_local_default";
  const node = await prisma.storageNode.findUniqueOrThrow({ where: { id: storageNodeId, driver: "LOCAL" } });
  const root = await seededTeamRoot(node);
  try { await run(name); } finally {
    const rows = await prisma.fileEntry.findMany({ where: { storageNodeId, OR: [{ relativePath: name }, { relativePath: { startsWith: name + "/" } }] }, select: { id: true } });
    const ids = rows.map(r => r.id);
    for (const id of ids) await rm(childPath(childPath(fileVersionDir(), storageNodeId), id), { recursive: true, force: true });
    await prisma.fileEntry.deleteMany({ where: { storageNodeId, id: { in: ids } } }); // cascades versions and preferences
    await prisma.mediaUploadSession.deleteMany({ where: { storageNodeId, filename: name } });
    await rm(childPath(root, name), { recursive: true, force: true });
  }
}
