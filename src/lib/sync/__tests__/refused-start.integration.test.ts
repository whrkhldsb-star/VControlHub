// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { decodeStructuredMessage, localizeStructuredMessage } from "@/lib/i18n/structured-message";
import { execRemoteCommand } from "@/lib/ssh/client";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { SyncEndpointError } from "../endpoint-failure";
import { buildSyncReportView } from "../report";
import { getSyncJob } from "../service-crud";
import { claimSyncJob, executeSyncJob, recordRefusedSyncStart } from "../service-runtime";

// Execution-time authorisation has its own tests (execution-actor).
vi.mock("@/lib/auth/execution-actor", () => ({ executionRefusal: vi.fn(async () => null), loadExecutionActor: vi.fn(async () => null) }));
// A stand-in target that runs no command at all, like a minimal image or an SFTP-only account.
vi.mock("@/lib/ssh/client", () => ({
	buildSshParamsFromServer: vi.fn(async (server: { host: string }) => ({ host: server.host })),
	execRemoteCommand: vi.fn(async ({ host, command }: { host: string; command: string }) =>
		host.startsWith("target") ? { exitCode: 127, stdout: "", stderr: "stand-in: command not available\n" }
			: { exitCode: 0, stdout: command.startsWith("realpath") ? "/srv/w7f-source\n" : "", stderr: "" }),
}));

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "1";
const id = randomUUID();

describe.skipIf(!enabled)("a sync that cannot start says why", () => {
	let jobId: string;
	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.server.createMany({ data: [
			{ id: `${id}a`, name: "w7f source box", host: "source.invalid", username: "fixture", hostKeySha256: "fixture-pin", tags: [] },
			{ id: `${id}b`, name: "w7f target box", host: "target.invalid", username: "fixture", hostKeySha256: "fixture-pin", tags: [] },
		] });
		jobId = (await prisma.syncJob.create({ data: { name: `w7f-${id}`, sourceServerId: `${id}a`, targetServerId: `${id}b`,
			sourcePath: "/srv/w7f-source", targetPath: "/srv/w7f-copy", syncType: "MIRROR", deleteOrphans: true } })).id;
	});
	afterAll(async () => {
		if (!enabled) return;
		await prisma.syncJob.deleteMany({ where: { id: jobId } });
		await prisma.server.deleteMany({ where: { id: { in: [`${id}a`, `${id}b`] } } });
	});

	it("[P2-5] records a run its target refused, with the side, the server, the directory and the missing command", async () => {
		const result = await executeSyncJob(jobId);
		expect(result).toMatchObject({ ok: false, status: "ERROR" });
		expect(result.failure).toBeInstanceOf(SyncEndpointError);
		expect(result.failure).toMatchObject({ status: 422, details: { side: "target", reason: "missingCommand" } });

		// The job and its report keep the refusal: the page says it again in its reader's language.
		const job = await getSyncJob(jobId);
		expect(job).toMatchObject({ status: "ERROR", activeRunId: null });
		expect(job!.lastSyncResult).toBe("Failed: The target server w7f target box lacks the command realpath, which the sync needs for /srv/w7f-copy. Install it on that server, then try again.");
		const stored = decodeStructuredMessage(job!.lastSyncError!);
		expect(stored).toMatchObject({ code: "backend.stored.sync.missingCommand.target", params: { server: "w7f target box", directory: "/srv/w7f-copy", command: "realpath" } });
		expect(localizeStructuredMessage(stored!, "zh")).toContain("目标端服务器 w7f target box 上没有同步需要的命令 realpath");
		const report = buildSyncReportView({ syncType: job!.syncType, lastSyncResult: job!.lastSyncResult, logs: job!.syncLogs.map(log => ({
			...log, startedAt: log.startedAt.toISOString(), completedAt: log.completedAt?.toISOString() ?? null })) });
		expect(report.history).toEqual([expect.objectContaining({ status: "FAILED", errorMessage: job!.lastSyncError })]);
	});

	it("[P2-5] refuses a second start while the first one runs, and records nothing for it", async () => {
		let release!: () => void;
		const held = new Promise<void>(resolve => { release = resolve; });
		let claimed!: () => void;
		const entered = new Promise<void>(resolve => { claimed = resolve; });
		const first = executeSyncJob(jobId, { onClaimed: async () => { claimed(); await held; } });
		try {
			await entered;
			const logs = await prisma.syncLog.count({ where: { syncJobId: jobId } });
			await expect(claimSyncJob(jobId)).rejects.toMatchObject({ status: 409, code: "CONFLICT", message: t("backend.sync.alreadyRunning") });
			// A refused inspection of a job that is running leaves the running job's record alone.
			await recordRefusedSyncStart(jobId, new SyncEndpointError({ side: "target", server: "w7f target box", directory: "/srv/w7f-copy" }, "unreachable"), new Date());
			expect(await prisma.syncLog.count({ where: { syncJobId: jobId } })).toBe(logs);
			expect(await prisma.syncJob.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({ status: "RUNNING" });
		} finally {
			release();
			await first;
		}
		expect(vi.mocked(execRemoteCommand)).toHaveBeenCalled();
	});

	it("[P2-5] records a start refused during its inspection as a failed run", async () => {
		const before = await prisma.syncLog.count({ where: { syncJobId: jobId } });
		const refusal = new SyncEndpointError({ side: "source", server: "w7f source box", directory: "/srv/w7f-source" }, "authentication");
		const startedAt = new Date();
		await new Promise(resolve => setTimeout(resolve, 20));
		await recordRefusedSyncStart(jobId, refusal, startedAt);
		const job = await getSyncJob(jobId);
		expect(job).toMatchObject({ status: "ERROR", lastSyncError: refusal.stored, lastSyncResult: `Failed: ${refusal.english}` });
		expect(await prisma.syncLog.count({ where: { syncJobId: jobId } })).toBe(before + 1);
		expect(job!.syncLogs[0]).toMatchObject({ status: "FAILED", startedAt });
		expect(job!.syncLogs[0]!.durationMs).toBeGreaterThanOrEqual(20);
	});
});
