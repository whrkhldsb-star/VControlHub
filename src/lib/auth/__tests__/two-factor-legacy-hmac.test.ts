import { createHmac } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { verifyTwoFactorChallenge } from "@/lib/auth/two-factor-challenge";
import { createTwoFactorRecoveryCodes, findMatchingTwoFactorRecoveryCode } from "@/lib/auth/two-factor-recovery";
import { config } from "@/lib/config/env";

const { db } = vi.hoisted(() => ({
  db: {
    setting: { findMany: vi.fn(), create: vi.fn() }, approvalPolicyOverride: { findMany: vi.fn() },
    $queryRaw: vi.fn(), $transaction: vi.fn(), server: { findMany: vi.fn() }, executionLog: { createMany: vi.fn() },
    commandRequest: { findFirst: vi.fn(), create: vi.fn() }, commandTarget: { findMany: vi.fn() },
    scheduledTask: { findFirst: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), findUniqueOrThrow: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    scheduledTaskRun: { create: vi.fn(), createMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  }, ownerSession: vi.fn(), executeAuth: vi.fn(), enqueue: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
beforeEach(() => { vi.resetAllMocks(); db.setting.findMany.mockResolvedValue([]); });

it("counts a valid legacy HMAC among the atomic update's remaining entries", async () => {
  const legacyCode = "ABCD-EFGH-JKLM";
  const legacy = createHmac("sha256", config.auth.sessionSecret || "dev-only-session-secret-change-me")
    .update("vcontrolhub:2fa-recovery:ABCDEFGHJKLM").digest("base64url");
  expect(findMatchingTwoFactorRecoveryCode(legacyCode, [legacy])).toBe(legacy);
  db.$queryRaw.mockResolvedValue([{ remaining: [legacy, "v2:unreadable", "bad-hash"] }]);
  const { hashes, codes } = createTwoFactorRecoveryCodes(1);
  expect(await verifyTwoFactorChallenge({ userId: "user", code: codes[0]!, sealedSecret: "seed", storedRecoveryCodes: hashes }))
    .toEqual({ valid: true, usedRecoveryCode: true, remainingUsableRecoveryCodes: 1 });
});
