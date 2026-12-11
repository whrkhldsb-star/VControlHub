import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { db } = vi.hoisted(() => {
	const fn = () => vi.fn();
	return {
		db: {
			$queryRaw: fn(), $executeRaw: fn(), $transaction: fn(),
			shareLink: { findFirst: fn(), findMany: fn(), findUniqueOrThrow: fn(), updateMany: fn(), deleteMany: fn() },
			shareAccessLog: { findMany: fn() }, team: { findFirst: fn() },
			alertRule: { findFirst: fn(), findUnique: fn() },
			alertIncident: { findMany: fn() },
			mediaItem: { findMany: fn(), createMany: fn(), updateMany: fn(), deleteMany: fn() },
			fileEntry: { findMany: fn() },
			ticket: { findFirst: fn() },
			server: { findMany: fn() },
			commandRequest: { findMany: fn() },
			backupRecord: { findFirst: fn(), findUnique: fn(), updateMany: fn(), deleteMany: fn() },
			user: { count: fn(), findMany: fn() },
			job: { count: fn() },
			notification: { deleteMany: fn() },
			storageNode: { findMany: fn() },
			userStorageAccess: { findMany: fn() },
			deploymentRollbackRun: { findMany: fn() },
		},
		audit: vi.fn(),
		guard: { session: null as unknown },
	};
});

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/concurrency/advisory-lock", async importOriginal => ({
	...await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>(),
	acquireAdvisoryLock: vi.fn(async () => async () => undefined),
	tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined),
	lockForTransaction: vi.fn(async () => undefined),
}));
vi.mock("@/lib/notification/email", () => ({ sendAlertEmail: vi.fn() }));
vi.mock("@/lib/notification/telegram", () => ({ sendAlertTelegram: vi.fn() }));
const { scanMediaFromFileEntries } = await import("@/lib/media/service");

const ROOT = path.resolve(__dirname, "../../../..");
const text = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");

beforeEach(() => {
	vi.clearAllMocks();
	db.$transaction.mockImplementation(async (arg: unknown) => (typeof arg === "function" ? (arg as (tx: typeof db) => unknown)(db) : Promise.all(arg as unknown[])));
});

describe("S3-6: the media scan writes a page at once", () => {
	it("inserts the new rows in one statement and updates only rows that changed", async () => {
		db.storageNode.findMany.mockResolvedValue([]);
		db.userStorageAccess.findMany.mockResolvedValue([]);
		db.fileEntry.findMany
			.mockResolvedValueOnce([
				{ id: "new", name: "a.png", relativePath: "a.png", storageNodeId: "n1", mimeType: "image/png", size: BigInt(1) },
				{ id: "moved", name: "b.mp4", relativePath: "videos/b.mp4", storageNodeId: "n1", mimeType: "video/mp4", size: BigInt(2) },
				{ id: "same", name: "c.mp3", relativePath: "c.mp3", storageNodeId: "n1", mimeType: "audio/mpeg", size: BigInt(3) },
			])
			.mockResolvedValue([]);
		db.mediaItem.findMany
			.mockResolvedValueOnce([
				{ id: "m_moved", fileEntryId: "moved", name: "b.mp4", relativePath: "b.mp4", mimeType: "video/mp4", mediaType: "video", size: BigInt(2), storageNodeId: "n1" },
				{ id: "m_same", fileEntryId: "same", name: "c.mp3", relativePath: "c.mp3", mimeType: "audio/mpeg", mediaType: "audio", size: BigInt(3), storageNodeId: "n1" },
			])
			.mockResolvedValue([]);
		db.$queryRaw.mockResolvedValueOnce([{ mediaType: "image" }]);
		db.mediaItem.updateMany.mockResolvedValue({ count: 1 });
		db.mediaItem.deleteMany.mockResolvedValue({ count: 0 });

		const result = await scanMediaFromFileEntries("u1");

		expect(result).toMatchObject({ scanned: 3, upserted: 3, created: 1, updated: 1, unchanged: 1, byType: { image: 1, video: 1, audio: 1 } });
		expect(db.$queryRaw).toHaveBeenCalledOnce();
		expect(db.mediaItem.updateMany).toHaveBeenCalledOnce();
		expect(db.mediaItem.updateMany.mock.calls[0]![0]).toMatchObject({ where: { id: "m_moved" }, data: { relativePath: "videos/b.mp4" } });
	});

	it("follows a durable job's named stages while preserving the legacy split requests", () => {
		const button = text("src/app/media/media-scan-button.tsx");
		expect(button).toContain('"/api/media?job=1"');
		for (const stage of ["indexing", "scanning"]) expect(button).toContain(`mediaScanButton.stage.${stage}`);
		expect(text("src/app/api/media/route.ts")).toContain('if (search.get("scan") === "0") {');
		expect(text("src/app/api/media/route.ts")).toContain('search.get("index") !== "0"');
	});
});
