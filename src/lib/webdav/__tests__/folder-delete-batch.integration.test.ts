// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { getRecycleBinPage } from "@/lib/files/recycle-bin";
import { restoreRecycledEntry } from "@/lib/files/recycle-operations";
import { FOLDER_DELETE_JOIN_WINDOW_MS } from "@/lib/files/folder-delete-batch";
import { handleWebDavDelete } from "../handler";
import { buildWebDavHref } from "../handler-internals";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("a folder a WebDAV client deletes file by file", () => {
	const prefix = `davbatch-${randomUUID()}`;
	const other = `${prefix}-other`;
	const origin = "http://webdav.test";
	let root: string;
	const sessionOf = (userId: string) => ({ userId, username: userId, roles: ["admin" as const], mustChangePassword: false, currentTeamId: null });
	const session = sessionOf(prefix);
	const t = (key: string) => key;

	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.user.createMany({ data: [prefix, other].map((id) => ({ id, username: id, passwordHash: "not-a-login-hash" })) });
	});
	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "vch-davbatch-"));
		await prisma.storageNode.create({ data: { id: prefix, name: prefix, driver: "LOCAL", basePath: root } });
		for (const folder of ["photos", "photos/sub"]) {
			mkdirSync(join(root, folder), { recursive: true });
			await prisma.fileEntry.create({ data: { storageNodeId: prefix, relativePath: folder, name: folder.split("/").pop()!, entryType: "DIRECTORY" } });
		}
		for (const file of ["photos/a.jpg", "photos/b.jpg", "photos/sub/c.jpg", "photos/old.jpg", "photos/theirs.jpg"]) {
			writeFileSync(join(root, file), file);
			await prisma.fileEntry.create({ data: { storageNodeId: prefix, relativePath: file, name: file.split("/").pop()!, entryType: "FILE", size: BigInt(file.length) } });
		}
	});
	afterEach(async () => {
		await prisma.auditLog.deleteMany({ where: { actorId: { in: [prefix, other] } } });
		await prisma.fileEntry.deleteMany({ where: { storageNodeId: prefix } });
		await prisma.storageNode.deleteMany({ where: { id: prefix } });
		rmSync(root, { recursive: true, force: true });
	});
	afterAll(async () => {
		await prisma.user.deleteMany({ where: { id: { in: [prefix, other] } } });
		await prisma.$disconnect();
	});

	const del = (relativePath: string, by = session) => handleWebDavDelete({
		session: by, storageNodeId: prefix, relativePath, requestUrl: new URL(`${origin}${buildWebDavHref(prefix, relativePath, false)}`),
	});
	const bin = async () => (await getRecycleBinPage(session, { page: 1, pageSize: 50, nodeId: prefix })).entries;
	const live = async () => (await prisma.fileEntry.findMany({ where: { storageNodeId: prefix, isDeleted: false }, select: { relativePath: true } }))
		.map((row) => row.relativePath).sort();

	it("[R4-10] lists the folder once and brings everything back with it; an earlier delete and someone else's stay entries of their own", async () => {
		expect((await del("photos/old.jpg")).status).toBe(204);
		// Deleted on purpose before the folder was taken apart.
		await prisma.auditLog.updateMany({ where: { actorId: prefix }, data: { createdAt: new Date(Date.now() - FOLDER_DELETE_JOIN_WINDOW_MS - 60_000) } });
		expect((await del("photos/theirs.jpg", sessionOf(other))).status).toBe(204);
		for (const path of ["photos/a.jpg", "photos/sub/c.jpg", "photos/sub", "photos/b.jpg", "photos"]) {
			expect((await del(path)).status).toBe(204);
		}

		const entries = await bin();
		expect(entries.map((entry) => entry.relativePath).sort()).toEqual(["photos", "photos/old.jpg", "photos/theirs.jpg"]);
		const folder = entries.find((entry) => entry.relativePath === "photos")!;
		expect(folder.childCount).toBe(4);

		const form = new FormData();
		form.set("fileEntryId", folder.id);
		form.set("deleteBatchId", folder.deleteBatchId!);
		expect(await restoreRecycledEntry({ ...session, permissions: undefined }, form, t)).toMatchObject({ success: expect.anything() });

		expect(await live()).toEqual(["photos", "photos/a.jpg", "photos/b.jpg", "photos/sub", "photos/sub/c.jpg"]);
		expect((await bin()).map((entry) => entry.relativePath).sort()).toEqual(["photos/old.jpg", "photos/theirs.jpg"]);
	});
});
