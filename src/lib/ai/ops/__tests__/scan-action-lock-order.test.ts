import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
import { executeScanAction } from "@/lib/ai/ops/action-executor";

describe("Round 15 Track C remediations", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		prismaMock.jobEvent.create.mockResolvedValue({ id: "evt-1" });
		prismaMock.jobEvent.createMany.mockResolvedValue({ count: 0 });
		lockForTransactionMock.mockResolvedValue(undefined);
		tryAcquireAdvisoryLockMock.mockResolvedValue(async () => undefined);
	});

	describe("C-05: executeScanAction advisory lock ordering without LOCK TABLE settings", () => {
		it("acquires ai-ops-settings advisory lock BEFORE job FOR UPDATE and never locks the settings table", async () => {
			const order: string[] = [];
			lockForTransactionMock.mockImplementation(async (_tx: unknown, ns: string, key: string) => {
				order.push(`advisory:${ns}:${key}`);
			});
			const tx = {
				$queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
					const sql = strings.join(" ");
					if (sql.includes("FROM jobs")) {
						order.push("lock:jobs");
						return [{ id: "job-1" }];
					}
					if (sql.includes("FROM ai_providers")) {
						order.push("lock:ai_providers");
						return [{ id: "prov-1" }];
					}
					return [];
				}),
				$executeRaw: vi.fn().mockImplementation(async () => {
					order.push("executeRaw");
					return 0;
				}),
				job: {
					findUniqueOrThrow: vi.fn().mockResolvedValue({ payload: {} }),
					update: vi.fn().mockResolvedValue({ id: "job-1" }),
				},
				setting: {
					findMany: vi.fn().mockResolvedValue([
						{ key: "ai.ops.mode", value: "recommendation" },
					]),
				},
			};
			prismaMock.$transaction.mockImplementation(async (cb: (client: typeof tx) => Promise<unknown>) => cb(tx));

			const ac = new AbortController();
			const res = await executeScanAction(
				"job-1",
				"worker-1",
				1,
				{ id: "act-1", action: "alert.evaluate", risk: "low" },
				ac.signal,
				{ providerId: "", binding: "" },
			);

			expect(res.executed).toBe(false);
			expect(order[0]).toBe("advisory:ai-ops-settings:global");
			expect(order[1]).toBe("lock:jobs");
			expect(tx.$executeRaw).not.toHaveBeenCalled();
		});
	});

	describe("C-03: AI chat orchestrator revalidates session inside lock and before SSE send", () => {
		it("rechecks context inside withChatGeneration before persisting aiMessage and again post-commit before SSE send", () => {
			const content = readFileSync(
				path.resolve(process.cwd(), "src/lib/ai/chat-tool-execution.ts"),
				"utf8",
			);
			const execIdx = content.indexOf("const execution = await executeSafeAction(");
			const endIdx = content.indexOf("results.push(readResult);", execIdx);
			expect(execIdx).toBeGreaterThan(-1);
			expect(endIdx).toBeGreaterThan(execIdx);
			const action = content.slice(execIdx, endIdx);
			const lockIdx = action.indexOf("await withChatGeneration(input.conversationId, input.userMessageId, async (tx) => {");
			const inLockRecheckIdx = action.indexOf("await input.checkContext(tx);");
			const firstWriteIdx = action.indexOf("await tx.aiMessage.create(");
			const persistIdx = action.indexOf("content: JSON.stringify(execution)");
			const commitIdx = action.indexOf("}, input.leaseToken);", lockIdx);
			expect(lockIdx).toBeGreaterThan(-1);
			expect(inLockRecheckIdx).toBeGreaterThan(lockIdx);
			expect(firstWriteIdx).toBeGreaterThan(inLockRecheckIdx);
			expect(action.slice(firstWriteIdx, persistIdx)).toContain("content: JSON.stringify({ success: false, data: null, error: withheldMessage, redacted: true })");
			expect(persistIdx).toBeGreaterThan(firstWriteIdx);
			expect(commitIdx).toBeGreaterThan(persistIdx);
			expect(action.slice(commitIdx)).toMatch(/await input\.checkContext\(\);\s*input\.send\(\{\s*type: "tool_result"/);
		});
	});
});
