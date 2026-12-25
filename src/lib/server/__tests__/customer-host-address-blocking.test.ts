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

vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return {
    ...actual,
    assertSessionCredentialBinding: mocks.assertSessionCredentialBinding,
    captureSessionCredentialBinding: mocks.captureSessionCredentialBinding,
    verifiedSessionExpiresAt: mocks.verifiedSessionExpiresAt,
  };
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { ForbiddenError } from "@/lib/errors";
import { assertServerHostAllowedForSession } from "@/lib/server/host-address";

const fakeT = ((key: string) => key) as never;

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

  it("P2-2: blocks customer server hosts targeting loopback variants, RFC1918, metadata, or DNS-resolved internal IPs", async () => {
    const customer = { roles: [] as never[] };
    const admin = { roles: ["admin"] as never[] };

    for (const blockedLiteral of [
      "127.0.0.2",
      "::ffff:7f00:1",
      "::7f00:1",
      "10.0.0.5",
      "172.16.0.10",
      "192.168.1.50",
      "169.254.169.254",
      "fd00:ec2::254",
      "db.internal",
      "nas.local",
    ]) {
      await expect(
        assertServerHostAllowedForSession(blockedLiteral, customer, fakeT),
        blockedLiteral,
      ).rejects.toBeInstanceOf(ForbiddenError);
    }

    // DNS rebinding / split-horizon hostname resolving to loopback or private IP
    mocks.resolveOutboundAddresses.mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
    await expect(
      assertServerHostAllowedForSession("localtest.me", customer, fakeT),
    ).rejects.toBeInstanceOf(ForbiddenError);

    mocks.resolveOutboundAddresses.mockResolvedValueOnce([{ address: "10.0.0.9", family: 4 }]);
    await expect(
      assertServerHostAllowedForSession("priv.example.com", customer, fakeT),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // Public IP / public DNS resolves fine for customer
    mocks.resolveOutboundAddresses.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
    await expect(assertServerHostAllowedForSession("vps.example.com", customer, fakeT)).resolves.toBeUndefined();

    // Platform admin may still manage local and RFC1918 hosts
    await expect(assertServerHostAllowedForSession("127.0.0.1", admin, fakeT)).resolves.toBeUndefined();
    await expect(assertServerHostAllowedForSession("10.0.0.5", admin, fakeT)).resolves.toBeUndefined();
  });
});
