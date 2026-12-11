import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
  aiConversation: { findFirst: vi.fn() },
  server: { findMany: vi.fn() },
  aiHostedAction: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  commandRequest: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
  },
  commandTarget: {
    findMany: vi.fn(),
  },
  aiMessage: {
    upsert: vi.fn(),
    updateMany: vi.fn(),
  },
  setting: {
    findMany: vi.fn(),
  },
}));

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
import {
  getApprovalPolicySettings,
  invalidateApprovalPolicyCache,
} from "@/lib/command/approval-policy-settings";

describe("R19 Phase 4 review hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (fn: (tx: typeof prismaMock) => unknown) => fn(prismaMock));
  });

  it("drops stale in-flight approval-policy cache writes after invalidation (Carbon P2-4)", async () => {
    invalidateApprovalPolicyCache();
    let resolveStale!: (rows: Array<{ key: string; value: string }>) => void;
    const stalePromise = new Promise<Array<{ key: string; value: string }>>((resolve) => {
      resolveStale = resolve;
    });
    prismaMock.setting.findMany
      .mockReturnValueOnce(stalePromise)
      .mockResolvedValueOnce([{ key: "command.approvalPolicy", value: "always" }]);

    const first = getApprovalPolicySettings();
    // Policy updated & cache invalidated while the first DB read is still in flight.
    invalidateApprovalPolicyCache();
    resolveStale([{ key: "command.approvalPolicy", value: "never" }]);
    await first;

    // Next read MUST NOT see the stale "never" value; it must re-read "always".
    const fresh = await getApprovalPolicySettings();
    expect(fresh.commandApprovalPolicy).toBe("always");
    expect(prismaMock.setting.findMany).toHaveBeenCalledTimes(2);
    invalidateApprovalPolicyCache();
  });
});
