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
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
  approvalPolicyOverride: { findMany: vi.fn() },
}));

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
import {
  getApprovalPolicySettings,
  getScopedApprovalPolicies,
  invalidateApprovalPolicyCache,
} from "@/lib/command/approval-policy-settings";
import { getMaskOutputAtRestSetting, invalidateMaskOutputAtRestCache } from "../output-masker-settings";

describe("command cache invalidation after settings writes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateApprovalPolicyCache();
    invalidateMaskOutputAtRestCache();
    prismaMock.$transaction.mockImplementation(async (fn: (tx: typeof prismaMock) => unknown) => fn(prismaMock));
  });

  it("drops stale in-flight approval-policy cache writes after invalidation (Carbon P2-4)", async () => {
    const { setSetting } = await import("@/lib/settings/service");
    let resolveStale!: (rows: Array<{ key: string; value: string }>) => void;
    const stalePromise = new Promise<Array<{ key: string; value: string }>>((resolve) => {
      resolveStale = resolve;
    });
    prismaMock.setting.findMany
      .mockReturnValueOnce(stalePromise)
      .mockResolvedValueOnce([{ key: "command.approvalPolicy", value: "always" }]);

    const first = getApprovalPolicySettings();
    await setSetting("command.approvalPolicy", "always");
    resolveStale([{ key: "command.approvalPolicy", value: "never" }]);
    await first;

    // Next read MUST NOT see the stale "never" value; it must re-read "always".
    const fresh = await getApprovalPolicySettings();
    expect(fresh.commandApprovalPolicy).toBe("always");
    expect(prismaMock.setting.findMany).toHaveBeenCalledTimes(2);
  });

  it("invalidates policy, overrides and masking across server bundles only after commit", async () => {
    // The saving route can load a separate copy of the settings module.
    vi.resetModules();
    const { setManySettings, setSetting } = await import("@/lib/settings/service");
    const changes = [
      { key: "command.selfReview", value: "approvers" },
      { key: "command.maskOutputAtRest", value: "false" },
    ];
    prismaMock.setting.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([changes[0]]);
    prismaMock.setting.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ value: "false" });
    prismaMock.approvalPolicyOverride.findMany.mockResolvedValue([]);
    const readPolicy = async () => (await getScopedApprovalPolicies({ targets: [] })).platform.commandSelfReview;
    expect(await readPolicy()).toBe("platform_admins");
    expect(await getMaskOutputAtRestSetting()).toBe(true);

    await setSetting("ai.maxFullAutoTtlMinutes", "60");
    prismaMock.$transaction.mockImplementationOnce(async (write) => {
      await write(prismaMock);
      throw new Error("commit failed");
    });
    await expect(setManySettings(changes)).rejects.toThrow("commit failed");
    expect(await readPolicy()).toBe("platform_admins");
    expect(await getMaskOutputAtRestSetting()).toBe(true);
    expect(prismaMock.approvalPolicyOverride.findMany).toHaveBeenCalledOnce();

    await setManySettings(changes);
    expect(await readPolicy()).toBe("approvers");
    expect(await getMaskOutputAtRestSetting()).toBe(false);
    expect(prismaMock.approvalPolicyOverride.findMany).toHaveBeenCalledTimes(2);
  });
});
