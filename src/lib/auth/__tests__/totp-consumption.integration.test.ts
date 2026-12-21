// @vitest-environment node
import { randomUUID } from "node:crypto";
import { generate, generateSecret } from "otplib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { createTwoFactorRecoveryCodes } from "../two-factor-recovery";
import { verifyTwoFactorChallenge } from "../two-factor-challenge";
import { sealTwoFactorSecret } from "../two-factor-secret";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("durable TOTP consumption", () => {
  const id = `totp-fix-${randomUUID()}`;
  const secret = generateSecret();
  const sealedSecret = sealTwoFactorSecret(secret);
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id, username: id, passwordHash: "not-a-login-hash", status: "ACTIVE", twoFactorEnabled: true, twoFactorSecret: sealedSecret } });
  });
  afterAll(async () => { await prisma.user.deleteMany({ where: { id } }); await prisma.$disconnect(); });
  it("accepts exactly one concurrent attempt and rejects replay after module reload", async () => {
    const input = { userId: id, code: await generate({ secret }), sealedSecret, storedRecoveryCodes: [] };
    const results = await Promise.all(Array.from({ length: 5 }, () => verifyTwoFactorChallenge(input)));
    expect(results.filter((r) => r.valid)).toHaveLength(1);
    vi.resetModules();
    const fresh = await import("../two-factor-challenge");
    expect((await fresh.verifyTwoFactorChallenge(input)).valid).toBe(false);
    const freshDb = await import("@/lib/db"); await freshDb.prisma.$disconnect();
  });
  it("rejects an otherwise valid code after the stored secret was replaced", async () => {
    await prisma.user.update({ where: { id }, data: { lastAcceptedTotpStep: null } });
    const oldSecret = generateSecret();
    expect((await verifyTwoFactorChallenge({ userId: id, code: await generate({ secret: oldSecret }), sealedSecret: sealTwoFactorSecret(oldSecret), storedRecoveryCodes: [] })).valid).toBe(false);
  });
  it("accepts different recovery codes from one snapshot and spends each once", async () => {
    const { codes, hashes } = createTwoFactorRecoveryCodes(2);
    await prisma.user.update({ where: { id }, data: { twoFactorRecoveryCodes: hashes } });
    const attempt = (code: string) => verifyTwoFactorChallenge({ userId: id, code, sealedSecret, storedRecoveryCodes: hashes });
    const results = await Promise.all([attempt(codes[0]!), attempt(codes[1]!), attempt(codes[0]!)]);
    expect(results.filter(result => result.usedRecoveryCode)).toHaveLength(2);
    expect(results[1]?.valid).toBe(true);
    expect((await prisma.user.findUniqueOrThrow({ where: { id } })).twoFactorRecoveryCodes).toEqual([]);
  });
});
