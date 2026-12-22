// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { BACKUP_RETENTION_JOB_TYPE } from "../job-worker";
import { enqueueBackupCreation, enqueueBackupRetention } from "../manual-jobs";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("a repeated request for long backup work makes it once", () => {
	const id = randomUUID();
	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.user.create({ data: { id, username: `w7f-${id}`, passwordHash: "fixture" } });
	});
	afterAll(async () => {
		await prisma.backupRecord.deleteMany({ where: { createdBy: id } });
		await prisma.job.deleteMany({ where: { createdBy: id } });
		await prisma.user.deleteMany({ where: { id } });
	});

	it("[P2-3] answers a double click with the backup that is already waiting", async () => {
		const [first, second] = await Promise.all([
			enqueueBackupCreation({ type: "DATABASE", note: "w7f nightly" }, id),
			enqueueBackupCreation({ type: "DATABASE", note: "w7f nightly" }, id),
		]);
		expect(second.backup.id).toBe(first.backup.id);
		expect(second.jobId).toBe(first.jobId);
		expect([first.deduped, second.deduped].sort()).toEqual([false, true]);
		expect(await prisma.backupRecord.count({ where: { createdBy: id } })).toBe(1);
		expect(await prisma.job.count({ where: { createdBy: id, type: "backup.create" } })).toBe(1);

		// Another type or another note is another request.
		expect((await enqueueBackupCreation({ type: "FILES", note: "w7f nightly" }, id)).deduped).toBe(false);
		expect((await enqueueBackupCreation({ type: "DATABASE", note: "w7f before upgrade" }, id)).deduped).toBe(false);

		// Once the worker has started it, the same request queues a new backup.
		await prisma.job.update({ where: { id: first.jobId }, data: { status: "RUNNING" } });
		const third = await enqueueBackupCreation({ type: "DATABASE", note: "w7f nightly" }, id);
		expect(third).toMatchObject({ deduped: false });
		expect(third.backup.id).not.toBe(first.backup.id);
	});

	it("[P2-3] answers a repeated retention run with the one that is already waiting", async () => {
		const input = { olderThanDays: 30, keepLatestPerType: 3 };
		const [first, second] = await Promise.all([enqueueBackupRetention(input, id), enqueueBackupRetention(input, id)]);
		expect(second.jobId).toBe(first.jobId);
		expect(await prisma.job.count({ where: { createdBy: id, type: BACKUP_RETENTION_JOB_TYPE } })).toBe(1);
		// Other limits are another request.
		expect((await enqueueBackupRetention({ olderThanDays: 7, keepLatestPerType: 3 }, id)).deduped).toBe(false);
	});
});
