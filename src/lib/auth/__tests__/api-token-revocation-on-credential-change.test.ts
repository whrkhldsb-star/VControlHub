import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  userUpdateMany: vi.fn(),
  userUpdate: vi.fn(),
  apiTokenUpdateMany: vi.fn(),
  teamMemberDeleteMany: vi.fn(),
  userServerAccessDeleteMany: vi.fn(),
  userStorageAccessDeleteMany: vi.fn(),
  shareLinkFindUnique: vi.fn(),
  shareLinkUpdateMany: vi.fn(),
  teamCount: vi.fn(),
  userStorageAccessCount: vi.fn(),
  resolveOutboundAddresses: vi.fn(),
  verifyPassword: vi.fn(),
  hashPassword: vi.fn(),
  validatePasswordPolicy: vi.fn(),
  auditUserAction: vi.fn(),
  bumpUserSessionEpoch: vi.fn(),
  getApiSession: vi.fn(),
  assertSessionCredentialBinding: vi.fn(),
  captureSessionCredentialBinding: vi.fn(() => ({ fingerprint: "fp", epoch: 1 })),
  verifiedSessionExpiresAt: vi.fn(() => Date.now() + 60_000),
  lockManagedAccount: vi.fn(),
  withAccountTransaction: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    user: {
      findUnique: mocks.userFindUnique,
      updateMany: mocks.userUpdateMany,
      update: mocks.userUpdate,
    },
    apiToken: { updateMany: mocks.apiTokenUpdateMany },
    shareLink: {
      findUnique: mocks.shareLinkFindUnique,
      updateMany: mocks.shareLinkUpdateMany,
    },
    team: { count: mocks.teamCount },
    fileEntry: { findFirst: vi.fn(async () => null) },
    userStorageAccess: { count: mocks.userStorageAccessCount },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        shareLink: { findUnique: mocks.shareLinkFindUnique, updateMany: mocks.shareLinkUpdateMany },
        user: { updateMany: mocks.userUpdateMany, update: mocks.userUpdate },
        apiToken: { updateMany: mocks.apiTokenUpdateMany },
        teamMember: { deleteMany: mocks.teamMemberDeleteMany },
        userServerAccess: { deleteMany: mocks.userServerAccessDeleteMany },
        userStorageAccess: { deleteMany: mocks.userStorageAccessDeleteMany },
      }),
    ),
  },
}));

vi.mock("@/lib/security/outbound-dns", () => ({
  resolveOutboundAddresses: mocks.resolveOutboundAddresses,
}));

vi.mock("@/lib/auth/audit-log", () => ({
  auditUserAction: mocks.auditUserAction,
  auditSystemAction: vi.fn(),
}));

vi.mock("@/lib/auth/password", () => ({
  verifyPassword: mocks.verifyPassword,
  hashPassword: mocks.hashPassword,
}));

vi.mock("@/lib/auth/password-policy", () => ({
  validatePasswordPolicy: mocks.validatePasswordPolicy,
}));

vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return {
    ...actual,
    assertSessionCredentialBinding: mocks.assertSessionCredentialBinding,
    captureSessionCredentialBinding: mocks.captureSessionCredentialBinding,
    verifiedSessionExpiresAt: mocks.verifiedSessionExpiresAt,
  };
});

vi.mock("@/lib/auth/user-lock", () => ({
  lockManagedAccount: mocks.lockManagedAccount,
  lockUserRow: vi.fn(),
}));
import { changePassword } from "@/lib/auth/service";
import { bumpUserSessionEpoch } from "@/lib/auth/session";
import { applyTwoFactorCredentials } from "@/lib/auth/two-factor-settings";

describe("P1-2, P2-2, P2-3: DB & DNS security regression tests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.teamCount.mockResolvedValue(0);
    mocks.userStorageAccessCount.mockResolvedValue(0);
    mocks.apiTokenUpdateMany.mockResolvedValue({ count: 2 });
    mocks.shareLinkUpdateMany.mockResolvedValue({ count: 1 });
    mocks.userUpdateMany.mockResolvedValue({ count: 1 });
    mocks.userUpdate.mockResolvedValue({});
    mocks.teamMemberDeleteMany.mockResolvedValue({ count: 1 });
    mocks.userServerAccessDeleteMany.mockResolvedValue({ count: 0 });
    mocks.userStorageAccessDeleteMany.mockResolvedValue({ count: 0 });
    mocks.withAccountTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        teamMember: { deleteMany: mocks.teamMemberDeleteMany },
        userServerAccess: { deleteMany: mocks.userServerAccessDeleteMany },
        userStorageAccess: { deleteMany: mocks.userStorageAccessDeleteMany },
        shareLink: { updateMany: mocks.shareLinkUpdateMany },
        user: { update: mocks.userUpdate },
      }),
    );
  });

  it("P2-3: revokes active API tokens on password change and 2FA credential updates", async () => {
    const session = {
      userId: "user_1",
      username: "alice",
      roles: ["admin"] as never[],
      mustChangePassword: false,
      currentTeamId: null,
    };

    mocks.userFindUnique.mockResolvedValueOnce({
      id: "user_1",
      passwordHash: "old_hash",
      sessionEpoch: 0,
      mustChangePassword: false,
    });
    mocks.verifyPassword.mockResolvedValueOnce(true);
    mocks.validatePasswordPolicy.mockResolvedValueOnce(null);
    mocks.hashPassword.mockResolvedValueOnce("new_hash");

    const pwRes = await changePassword(
      {
        currentPassword: "OldPassword1!",
        newPassword: "NewPassword2!",
        confirmPassword: "NewPassword2!",
      },
      session,
    );
    expect(pwRes).toMatchObject({ success: true, revokedApiTokens: 2 });
    expect(mocks.auditUserAction).toHaveBeenCalledWith("user_1", "auth.password_change", { userId: "user_1", revokedApiTokens: 2 }, "WARNING");
    expect(mocks.apiTokenUpdateMany).toHaveBeenCalledWith({
      where: { createdBy: "user_1", revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });

    mocks.apiTokenUpdateMany.mockClear();
    await applyTwoFactorCredentials(
      session,
      { passwordHash: "new_hash", sessionEpoch: 1, twoFactorEnabled: false, twoFactorSecret: null },
      { twoFactorEnabled: true, twoFactorSecret: "sealed" },
    );
    expect(mocks.apiTokenUpdateMany).toHaveBeenCalledWith({
      where: { createdBy: "user_1", revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });

    mocks.apiTokenUpdateMany.mockClear();
    await bumpUserSessionEpoch("user_1");
    expect(mocks.apiTokenUpdateMany).toHaveBeenCalledWith({
      where: { createdBy: "user_1", revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
  });
});
