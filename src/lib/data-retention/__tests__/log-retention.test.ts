import { beforeEach, describe, expect, it, vi } from "vitest";

const delegates = vi.hoisted(() => {
	const make = () => ({ findMany: vi.fn(), deleteMany: vi.fn() });
	return {
		serverAgentJob: make(),
		mediaUploadSession: make(),
		playbookRun: make(),
		syncLog: make(),
		itsmEvent: make(),
		shareAccessLog: make(),
		cloudBillingSyncRun: make(),
	};
});
const uploadCleanup = vi.hoisted(() => vi.fn());
vi.mock("@/lib/storage/upload-chunks", () => ({ cleanupMediaUploadTempDir: uploadCleanup }));
vi.mock("@/lib/db", () => ({ prisma: { ...delegates, $executeRaw: vi.fn(), $transaction: (fn: (tx: typeof delegates) => Promise<unknown>) => fn(delegates) } }));
vi.mock("@/lib/config/env", () => ({ config: { retention: { logRetentionDays: null } } }));

import { LOG_RETENTION_TABLES, pruneLogTables } from "../log-retention";

const NOW = new Date("2026-10-05T00:00:00Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);

beforeEach(() => {
	uploadCleanup.mockReset().mockResolvedValue(undefined);
	for (const delegate of Object.values(delegates)) {
		delegate.findMany.mockReset().mockResolvedValue([]);
		delegate.deleteMany.mockReset().mockImplementation(async ({ where }) => ({ count: typeof where.id === "string" ? 1 : where.id.in.length }));
	}
});

describe("pruneLogTables", () => {
	it("deletes only terminal rows older than each table's retention", async () => {
		delegates.serverAgentJob.findMany.mockResolvedValueOnce([{ id: "j1" }, { id: "j2" }]);
		const result = await pruneLogTables({ now: NOW });
		expect(result.deleted).toEqual({ serverAgentJob: 2 });
		const agentWhere = delegates.serverAgentJob.findMany.mock.calls[0]![0].where;
		expect(agentWhere.createdAt.lt).toEqual(daysAgo(LOG_RETENTION_TABLES.serverAgentJob.days));
		expect(delegates.playbookRun.findMany.mock.calls[0]![0].where.status.in).not.toContain("running");
		expect(delegates.syncLog.findMany.mock.calls[0]![0].where.status.in).not.toContain("RUNNING");
		expect(delegates.mediaUploadSession.findMany.mock.calls[0]![0].where.status.in).not.toContain("UPLOADING");
		expect(delegates.shareAccessLog.findMany.mock.calls[0]![0].where.accessedAt.lt).toEqual(daysAgo(180));
		expect(delegates.serverAgentJob.deleteMany).toHaveBeenCalledWith({ where: { ...agentWhere, id: { in: ["j1", "j2"] } } });
	});

	it("excludes unacknowledged Agent cancellations at selection and again at deletion", async () => {
		delegates.serverAgentJob.findMany.mockResolvedValueOnce([{ id: "job" }]);
		await pruneLogTables({ now: NOW });
		const terminal = [
			{ status: { in: ["COMPLETED", "FAILED"] } },
			{ status: "CANCELLED", completedAt: { not: null } },
		];
		expect(delegates.serverAgentJob.findMany.mock.calls[0]![0].where.OR).toEqual(terminal);
		expect(delegates.serverAgentJob.deleteMany.mock.calls[0]![0].where.OR).toEqual(terminal);
	});

	it("rechecks terminal status, completed retention and category before deleting ITSM ids", async () => {
		delegates.itsmEvent.findMany.mockResolvedValueOnce([{ id: "normal" }]).mockResolvedValueOnce([{ id: "rejected" }]);
		await pruneLogTables({ now: NOW });
		for (const [index, id, days] of [[0, "normal", 90], [1, "rejected", 7]] as const) {
			const where = delegates.itsmEvent.findMany.mock.calls[index]![0].where;
			expect(where).toEqual({
				eventType: index === 0 ? { not: "security.rejected" } : "security.rejected",
				OR: [{ status: { in: ["ok", "ignored"] } }, { status: "error", externalId: null }],
				createdAt: { lt: daysAgo(days) }, payload: { path: ["terminalAtMs"], lt: daysAgo(days).getTime() },
			});
			expect(delegates.itsmEvent.deleteMany).toHaveBeenCalledWith({ where: { ...where, id: { in: [id] } } });
		}
	});

	it("keeps upload sessions that await manual recovery", async () => {
		// Their metadata is what the recovery runbook lists; the chunks stay on disk.
		delegates.mediaUploadSession.findMany.mockResolvedValueOnce([{ id: "m1" }]);
		await pruneLogTables({ now: NOW });
		expect(delegates.mediaUploadSession.findMany.mock.calls[0]![0].where.recoveryRequired).toBe(false);
		expect(delegates.mediaUploadSession.deleteMany).toHaveBeenCalledWith({ where: { ...delegates.mediaUploadSession.findMany.mock.calls[0]![0].where, id: "m1" } });
		expect(uploadCleanup).toHaveBeenCalledWith("m1");
	});

	it("only cleans still-expired recovery sessions, and leaves a failed cleanup retryable", async () => {
		delegates.mediaUploadSession.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "reviewed" }, { id: "busy" }, { id: "expired" }]);
		delegates.mediaUploadSession.deleteMany.mockResolvedValueOnce({ count: 0 });
		uploadCleanup.mockRejectedValueOnce(new Error("file busy"));
		const result = await pruneLogTables({ now: NOW });
		expect(uploadCleanup.mock.calls).toEqual([["busy"], ["expired"]]);
		expect(result.deleted.mediaUploadRecovery).toBe(1);
		expect(result.failed.mediaUploadRecovery).toBe("file busy");
		expect(delegates.mediaUploadSession.deleteMany).toHaveBeenCalledWith({ where: { id: "reviewed", status: { in: ["FAILED"] }, updatedAt: { lt: daysAgo(90) }, recoveryRequired: true } });
	});

	it("works through a backlog in bounded batches and reports the table as truncated", async () => {
		const batch = Array.from({ length: 2_000 }, (_, index) => ({ id: `s${index}` }));
		delegates.shareAccessLog.findMany.mockResolvedValue(batch);
		const result = await pruneLogTables({ now: NOW });
		expect(delegates.shareAccessLog.findMany).toHaveBeenCalledTimes(10);
		expect(result.deleted.shareAccessLog).toBe(20_000);
		expect(result.truncated).toEqual(["shareAccessLog"]);
	});

	it("keeps going when one table fails and honours the 0-days kill switch", async () => {
		delegates.itsmEvent.findMany.mockRejectedValueOnce(new Error("db down"));
		const result = await pruneLogTables({ now: NOW });
		expect(result.failed).toEqual({ itsmEvent: "db down" });
		expect(delegates.cloudBillingSyncRun.findMany).toHaveBeenCalled();

		for (const delegate of Object.values(delegates)) delegate.findMany.mockClear();
		await pruneLogTables({ now: NOW, overrideDays: 0 });
		for (const delegate of Object.values(delegates)) expect(delegate.findMany).not.toHaveBeenCalled();
	});
});
