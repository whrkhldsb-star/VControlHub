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

vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction, auditSystemAction: vi.fn() }));

vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return {
    ...actual,
    assertSessionCredentialBinding: mocks.assertSessionCredentialBinding,
    captureSessionCredentialBinding: mocks.captureSessionCredentialBinding,
    verifiedSessionExpiresAt: mocks.verifiedSessionExpiresAt,
  };
});

vi.mock("@/lib/user/row-lock", () => ({
  lockManagedAccount: mocks.lockManagedAccount,
}));
vi.mock("@/lib/auth/user-lock", () => ({ lockUserRow: vi.fn() }));

vi.mock("@/lib/user/admin-invariant", () => ({
  withAccountTransaction: mocks.withAccountTransaction,
}));

import { NotFoundError } from "@/lib/errors";
import { authorizeShareDownload } from "@/lib/share-link/service";
import { removeTeamMember } from "@/lib/team/service";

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

  it("P1-2: revokes customer share links created by a removed member even when the user has zero Role rows", async () => {
    // Active share created by a customer member (roles: [], teamMembership now null after removal)
    mocks.shareLinkFindUnique.mockResolvedValue({
      id: "sh_1",
      tokenHash: "hash",
      createdBy: "cust_user_1",
      teamId: "team_1",
      storageNodeId: "node_1",
      path: "report.pdf",
      revokedAt: null,
      expiresAt: null,
      passwordHash: null,
      maxDownloads: null,
      downloadCount: 0,
      agentRootIdentity: null,
      storageNode: {
        id: "node_1",
        teamId: "team_1",
        driver: "LOCAL",
        basePath: "/srv/team_1",
        server: null,
      },
    });
    mocks.userFindUnique.mockResolvedValue({
      status: "ACTIVE",
      roles: [], // Customer accounts carry no platform Role rows
      teamMembership: null, // Member was removed from the customer
    });

    await expect(authorizeShareDownload("raw-token", undefined)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("P1-2: removeTeamMember revokes active share links created by the removed member in that team", async () => {
    await removeTeamMember("team_1", "cust_user_1", {
      userId: "admin_1",
      username: "admin",
      roles: ["admin"],
      mustChangePassword: false,
      currentTeamId: null,
    });

    expect(mocks.shareLinkUpdateMany).toHaveBeenCalledWith({
      where: { createdBy: "cust_user_1", teamId: "team_1", revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
  });
});
