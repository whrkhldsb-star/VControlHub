// @vitest-environment node
/**
 * OP2 low-priority polish, shards 3 (files, shares, media, storage, image bed) and 4 (alerts, tickets,
 * notifications, backups, cost, status, E2E). One block per item, named by its id; the services run against a
 * mocked database, so what is asserted is the rule. The suites next to each module hold the longer scenarios.
 */
import { mkdtemp, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
const { deleteBackupRecord, JOBS_READING_A_BACKUP, openBackupArtifact } = await import("@/lib/backup/record-actions");
const { restoreRunbookFile } = await import("@/app/backups/restore-backup-button");

const ROOT = path.resolve(__dirname, "../../../..");
const text = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");

const admin = { userId: "u_admin", roles: ["admin" as const], currentTeamId: null };

beforeEach(() => {
	vi.clearAllMocks();
	db.$transaction.mockImplementation(async (arg: unknown) => (typeof arg === "function" ? (arg as (tx: typeof db) => unknown)(db) : Promise.all(arg as unknown[])));
});

describe("S4-10: one backup can be downloaded or deleted", () => {
	it("hands out a completed backup's file, from inside the backup root only, to a platform administrator", async () => {
		const projectRoot = await mkdtemp(path.join(tmpdir(), "op2-backup-"));
		try {
			await mkdir(path.join(projectRoot, "backups"), { recursive: true });
			await writeFile(path.join(projectRoot, "backups", "db.sql.gz"), "backup-bytes");
			const record = { id: "b1", teamId: null, status: "COMPLETED", filePath: "db.sql.gz", type: "DATABASE", updatedAt: new Date(), createdBy: "u_admin" };
			db.backupRecord.findFirst.mockResolvedValue(record);
			db.user.count.mockResolvedValueOnce(1);
			const artifact = await openBackupArtifact({ id: "b1", session: admin, projectRoot });
			expect(artifact).toMatchObject({ fileName: "db.sql.gz", size: 12 });

			// The platform's backups hold every customer: nobody else gets them.
			db.user.count.mockResolvedValueOnce(0);
			await expect(openBackupArtifact({ id: "b1", session: admin, projectRoot })).rejects.toMatchObject({ status: 403 });
			db.backupRecord.findFirst.mockResolvedValue({ ...record, status: "RUNNING" });
			db.user.count.mockResolvedValueOnce(1);
			await expect(openBackupArtifact({ id: "b1", session: admin, projectRoot })).rejects.toMatchObject({ status: 400 });
			db.backupRecord.findFirst.mockResolvedValue({ ...record, filePath: "../outside.sql.gz" });
			db.user.count.mockResolvedValueOnce(1);
			await expect(openBackupArtifact({ id: "b1", session: admin, projectRoot })).rejects.toMatchObject({ status: 400 });
		} finally {
			await rm(projectRoot, { recursive: true, force: true });
		}
	});

	it("deletes a finished backup and its file the way the retention clean-up does, and not while a job reads it", async () => {
		const projectRoot = await mkdtemp(path.join(tmpdir(), "op2-backup-"));
		try {
			await mkdir(path.join(projectRoot, "backups"), { recursive: true });
			const file = path.join(projectRoot, "backups", "files.tar.gz");
			await writeFile(file, "x");
			const record = { id: "b2", teamId: null, status: "FAILED", filePath: "files.tar.gz", type: "FILES", updatedAt: new Date(), createdBy: "u_admin" };
			db.backupRecord.findFirst.mockResolvedValue(record);
			db.user.count.mockResolvedValue(1);

			db.$queryRaw.mockResolvedValueOnce([{ held: false }]);
			await expect(deleteBackupRecord({ id: "b2", session: admin, projectRoot })).rejects.toMatchObject({ status: 409 });
			expect(db.job.count).not.toHaveBeenCalled();
			db.$queryRaw.mockResolvedValueOnce([{ held: true }]);
			db.job.count.mockResolvedValueOnce(1);
			await expect(deleteBackupRecord({ id: "b2", session: admin, projectRoot })).rejects.toMatchObject({ status: 409 });

			db.job.count.mockResolvedValueOnce(0);
			db.backupRecord.updateMany.mockResolvedValueOnce({ count: 1 });
			db.backupRecord.deleteMany.mockResolvedValueOnce({ count: 1 });
			db.$queryRaw.mockResolvedValueOnce([{ held: true }]).mockResolvedValueOnce([{ used: false }]);
			await expect(deleteBackupRecord({ id: "b2", session: admin, projectRoot })).resolves.toMatchObject({ id: "b2", outcome: "deleted" });
			expect(db.backupRecord.updateMany.mock.calls[0]![0]).toMatchObject({ where: { id: "b2", status: "FAILED" }, data: { status: "PRUNING" } });
			await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });

			db.backupRecord.findFirst.mockResolvedValue({ ...record, status: "RUNNING" });
			await expect(deleteBackupRecord({ id: "b2", session: admin, projectRoot })).rejects.toMatchObject({ status: 400 });
		} finally {
			await rm(projectRoot, { recursive: true, force: true });
		}
	});

	it("waits for the same jobs the worker runs against a backup", () => {
		const worker = text("src/lib/backup/job-worker.ts");
		for (const type of JOBS_READING_A_BACKUP) expect(worker).toContain(`"${type}"`);
		expect(worker).toContain(`BACKUP_DRILL_JOB_TYPE = "backup.drill"`);
		expect(worker).toContain(`BACKUP_RESTORE_JOB_TYPE = "backup.restore"`);
		expect(worker).toContain(`BACKUP_OFFSITE_SYNC_JOB_TYPE = "backup.offsite-sync"`);
	});

	it("saves the offline restore steps as a file, and warns before the step that stops the page", () => {
		const file = restoreRunbookFile("Offline restore steps", [{ label: "Stop services", command: "systemctl stop vch" }], "cl/../x y");
		expect(file).toEqual({ name: "restore-clxy.txt", text: "# Offline restore steps\n\n# 1. Stop services\nsystemctl stop vch\n" });
		const dialog = text("src/app/backups/restore-backup-button.tsx");
		expect(dialog.indexOf('data-testid="restore-stop-warning"')).toBeLessThan(dialog.indexOf("{steps.map((step) => ("));
	});
});
