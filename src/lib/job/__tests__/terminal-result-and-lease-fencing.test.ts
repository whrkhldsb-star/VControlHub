import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { JobStatus } from "@prisma/client";

const { prismaMock, lockForTransactionMock, tryAcquireAdvisoryLockMock } = vi.hoisted(() => ({
	prismaMock: {
		$transaction: vi.fn(),
		$queryRaw: vi.fn(),
		$executeRaw: vi.fn(),
		job: {
			findUnique: vi.fn(),
			findUniqueOrThrow: vi.fn(),
			findFirst: vi.fn(),
			findMany: vi.fn(),
			update: vi.fn(),
			updateMany: vi.fn(),
			updateManyAndReturn: vi.fn(),
		},
		jobEvent: {
			create: vi.fn(),
			createMany: vi.fn(),
		},
		setting: {
			findMany: vi.fn(),
			upsert: vi.fn(),
		},
		backupSchedule: {
			findMany: vi.fn(),
		},
	},
	lockForTransactionMock: vi.fn(),
	tryAcquireAdvisoryLockMock: vi.fn(),
	escalateBreachedTicketsMock: vi.fn(),
	deliverQueuedEventMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
	prisma: prismaMock,
}));

vi.mock("@/lib/concurrency/advisory-lock", async () => {
	const actual = await vi.importActual<typeof import("@/lib/concurrency/advisory-lock")>("@/lib/concurrency/advisory-lock");
	return {
		...actual,
		lockForTransaction: lockForTransactionMock,
		tryAcquireAdvisoryLock: tryAcquireAdvisoryLockMock,
	};
});
import { failJobTerminal } from "@/lib/job/service-lifecycle";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";

describe("Round 15 Track C remediations", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		prismaMock.jobEvent.create.mockResolvedValue({ id: "evt-1" });
		prismaMock.jobEvent.createMany.mockResolvedValue({ count: 0 });
		lockForTransactionMock.mockResolvedValue(undefined);
		tryAcquireAdvisoryLockMock.mockResolvedValue(async () => undefined);
	});

	describe("C-07: failJobTerminal persists options.result onto Job.result", () => {
		it("writes result into Job.updateMany data atomically inside a transaction when provided", async () => {
			prismaMock.$transaction.mockImplementation(async (cb: (tx: typeof prismaMock) => Promise<unknown>) => cb(prismaMock));
			prismaMock.job.updateMany.mockResolvedValue({ count: 1 });
			prismaMock.job.findUnique.mockResolvedValue({ type: "command.execute", status: JobStatus.FAILED, payload: {} });
			await failJobTerminal("job-term-1", "worker-1", "terminal boom", {
				attempts: 1,
				result: { commandRequestId: "cmd-1", status: "FAILED" },
			});
			expect(prismaMock.job.updateMany).toHaveBeenCalledWith(
				expect.objectContaining({
					data: expect.objectContaining({
						status: JobStatus.FAILED,
						result: { commandRequestId: "cmd-1", status: "FAILED" },
					}),
				}),
			);
		});
	});

	describe("C-04: Repo-wide durable worker lease-fencing invariants", () => {
		it("every hardened durable worker handles LeaseLostError and forwards attempts", () => {
			const workers = [
				"src/lib/backup/job-worker.ts",
				"src/lib/backup/schedule-worker.ts",
				"src/lib/ticket/sla-worker.ts",
				"src/lib/itsm/outbound-worker.ts",
				"src/lib/cost/snapshot-worker.ts",
				"src/lib/command/execution-worker.ts",
			];
			for (const rel of workers) {
				const content = readFileSync(path.resolve(process.cwd(), rel), "utf8");
				expect(content, `${rel} must handle LeaseLostError`).toContain("LeaseLostError");
				expect(content, `${rel} must pass attempts: job.attempts`).toContain("attempts: job.attempts");
				expect(content, `${rel} must gate on initial heartbeat lease count`).toMatch(/if\s*\(\s*(?:!(?:initial)?[lL]ease\.count|lease\s*&&\s*lease\.count\s*===\s*0)\s*\)/);
			}
		});

		it("verifies LeaseLostError class identity", () => {
			const err = new LeaseLostError("job-x");
			expect(err).toBeInstanceOf(LeaseLostError);
			expect(err.name).toBe("LeaseLostError");
		});
	});
});
