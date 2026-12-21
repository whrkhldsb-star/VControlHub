import { beforeEach, describe, expect, it, vi } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: { verifyTOTP: vi.fn(), userUpdateMany: vi.fn(), execute: vi.fn() },
}));

vi.mock("otplib", () => ({ verify: mocks.verifyTOTP }));
vi.mock("@/lib/db", () => ({
  prisma: { $queryRaw: mocks.execute, user: { updateMany: mocks.userUpdateMany } },
}));

const { verifyTwoFactorChallenge, isAcceptableTwoFactorCodeShape } = await import(
  "../two-factor-challenge"
);
const { createTwoFactorRecoveryCodes } = await import("../two-factor-recovery");
const { sealTwoFactorSecret } = await import("../two-factor-secret");
const { DB_UTC_NOW } = await import("@/lib/db/utc-now");

describe("isAcceptableTwoFactorCodeShape", () => {
  it("accepts either factor and nothing else", () => {
    expect(isAcceptableTwoFactorCodeShape("123456")).toBe(true);
    expect(isAcceptableTwoFactorCodeShape("ABCD-EFGH-JKLM")).toBe(true);
    expect(isAcceptableTwoFactorCodeShape("abcd efgh jklm")).toBe(true);
    expect(isAcceptableTwoFactorCodeShape("12345")).toBe(false);
    expect(isAcceptableTwoFactorCodeShape("1234567")).toBe(false);
    // I/O/0/1 are excluded from the recovery alphabet to avoid transcription errors.
    expect(isAcceptableTwoFactorCodeShape("ABCDEFGHJKL0")).toBe(false);
    expect(isAcceptableTwoFactorCodeShape("")).toBe(false);
  });
});

describe("verifyTwoFactorChallenge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.execute.mockResolvedValue([{ remaining: [] }]);
    mocks.userUpdateMany.mockResolvedValue({ count: 1 });
  });

  it("accepts an authenticator code without touching recovery codes", async () => {
    mocks.verifyTOTP.mockResolvedValue({ valid: true, timeStep: 12345678 });
    const generated = createTwoFactorRecoveryCodes(3);

    const result = await verifyTwoFactorChallenge({
      userId: "u1",
      code: "123456",
      sealedSecret: sealTwoFactorSecret("SEED"),
      storedRecoveryCodes: generated.hashes,
    });

    expect(result).toEqual({ valid: true, usedRecoveryCode: false });
    expect(mocks.verifyTOTP).toHaveBeenCalledWith(expect.objectContaining({ secret: "SEED" }));
    expect(mocks.userUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { lastAcceptedTotpStep: 12345678 } }));
  });

  it("consumes exactly the matching recovery code when no authenticator code is given", async () => {
    mocks.verifyTOTP.mockResolvedValue({ valid: false });
    const generated = createTwoFactorRecoveryCodes(3);
    mocks.execute.mockResolvedValue([{ remaining: [generated.hashes[0], generated.hashes[2], "v2:unreadable"] }]);

    const result = await verifyTwoFactorChallenge({
      userId: "u1",
      code: generated.codes[1]!,
      sealedSecret: "SEED",
      storedRecoveryCodes: generated.hashes,
    });

    expect(result).toEqual({ valid: true, usedRecoveryCode: true, remainingUsableRecoveryCodes: 2 });
    expect(mocks.execute).toHaveBeenCalledWith(expect.anything(), generated.hashes[1], DB_UTC_NOW, "u1", "SEED", generated.hashes[1]);
  });

  it("stamps the consumed recovery code on the database's UTC clock, not the session time zone", async () => {
    mocks.verifyTOTP.mockResolvedValue({ valid: false });
    const generated = createTwoFactorRecoveryCodes(2);
    await verifyTwoFactorChallenge({ userId: "u1", code: generated.codes[0]!, sealedSecret: "SEED", storedRecoveryCodes: generated.hashes });
    const [strings, ...values] = mocks.execute.mock.calls[0]!;
    expect((strings as string[]).join("?")).not.toMatch(/NOW\(\)/i);
    expect(values).toContain(DB_UTC_NOW);
  });

  it("loses the race when another request already consumed the same code", async () => {
    mocks.verifyTOTP.mockResolvedValue({ valid: false });
    mocks.execute.mockResolvedValue([]);
    const generated = createTwoFactorRecoveryCodes(2);

    const result = await verifyTwoFactorChallenge({
      userId: "u1",
      code: generated.codes[0]!,
      sealedSecret: "SEED",
      storedRecoveryCodes: generated.hashes,
    });

    expect(result).toEqual({ valid: false, usedRecoveryCode: false });
  });

  it("rejects an unknown recovery code without a write", async () => {
    mocks.verifyTOTP.mockResolvedValue({ valid: false });
    const generated = createTwoFactorRecoveryCodes(2);

    const result = await verifyTwoFactorChallenge({
      userId: "u1",
      code: "AAAA-BBBB-CCCC",
      sealedSecret: "SEED",
      storedRecoveryCodes: generated.hashes,
    });

    expect(result).toEqual({ valid: false, usedRecoveryCode: false });
    expect(mocks.userUpdateMany).not.toHaveBeenCalled();
  });

  it("never asks otplib to verify a code that is not 6 digits", async () => {
    mocks.verifyTOTP.mockResolvedValue({ valid: true, timeStep: 12345678 });
    const generated = createTwoFactorRecoveryCodes(1);

    await verifyTwoFactorChallenge({
      userId: "u1",
      code: generated.codes[0]!,
      sealedSecret: "SEED",
      storedRecoveryCodes: generated.hashes,
    });

    expect(mocks.verifyTOTP).not.toHaveBeenCalled();
  });
});
