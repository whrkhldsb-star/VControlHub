import path from "node:path";
import { realpath, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { prisma } from "../../src/lib/db";
import { DEFAULT_FILE_VERSION_DIR } from "../../src/lib/storage/file-versions";
import { childPath, requireTestDatabase } from "./test-database";

/** FileEntry keeps the original path even in the recycle bin. The UUID directory is exclusively ours. */
export async function withFileFixture(kind: "queue" | "enhanced", run: (name: string) => Promise<void>) {
	await requireTestDatabase();
	const name = `qa-${kind}-${randomUUID()}${kind === "queue" ? ".bin" : ""}`;
	const storageNodeId = "node_local_default";
	const node = await prisma.storageNode.findUniqueOrThrow({ where: { id: storageNodeId, driver: "LOCAL" } });
	const root = await realpath(node.basePath!);
	const storage = await realpath(process.env.STORAGE_ROOT!);
	if (!node.teamId || root !== path.join(storage, "teams", node.teamId)) throw Error("Unexpected seeded storage root");
	try { await run(name); } finally {
		const rows = await prisma.fileEntry.findMany({ where: { storageNodeId, OR: [{ relativePath: name }, { relativePath: { startsWith: name + "/" } }] }, select: { id: true } });
		const ids = rows.map(r => r.id);
		for (const id of ids) await rm(childPath(childPath(DEFAULT_FILE_VERSION_DIR, storageNodeId), id), { recursive: true, force: true });
		await prisma.fileEntry.deleteMany({ where: { storageNodeId, id: { in: ids } } }); // cascades versions and preferences
		await prisma.mediaUploadSession.deleteMany({ where: { storageNodeId, filename: name } });
		await rm(childPath(root, name), { recursive: true, force: true });
	}
}
