import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  statBackingObject: vi.fn(),
  streamStorageFile: vi.fn(),
  assertUploadDiskReserve: vi.fn(async () => undefined),
  resolveOutboundAddresses: vi.fn(),
  itsmConnectionFindUnique: vi.fn(),
  itsmEventFindFirst: vi.fn(),
  itsmEventCreate: vi.fn(),
  itsmEventUpdate: vi.fn(),
  teamCount: vi.fn(async () => 0),
  shareLinkFindUnique: vi.fn(),
  userFindUnique: vi.fn(),
  fileEntryFindFirst: vi.fn(async () => null),
  userStorageAccessCount: vi.fn(async () => 0),
}));

vi.mock("@/lib/storage/fs-backend", () => ({
  statBackingObject: mocks.statBackingObject,
}));
vi.mock("@/lib/security/outbound-dns", () => ({
  resolveOutboundAddresses: mocks.resolveOutboundAddresses,
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    itsmConnection: { findUnique: mocks.itsmConnectionFindUnique },
    itsmEvent: {
      findFirst: mocks.itsmEventFindFirst,
      create: mocks.itsmEventCreate,
      update: mocks.itsmEventUpdate,
    },
    team: { count: mocks.teamCount },
    shareLink: { findUnique: mocks.shareLinkFindUnique },
    user: { findUnique: mocks.userFindUnique },
    fileEntry: { findFirst: mocks.fileEntryFindFirst },
    userStorageAccess: { count: mocks.userStorageAccessCount },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        shareLink: { findUnique: mocks.shareLinkFindUnique },
        itsmEvent: { findFirst: mocks.itsmEventFindFirst, update: mocks.itsmEventUpdate },
        $queryRaw: vi.fn(async () => [{ id: "evt_1" }]),
      }),
    ),
  },
}));
vi.mock("@/lib/crypto/service", () => ({
  isEncrypted: () => false,
  decrypt: (v: string) => v,
  encrypt: (v: string) => v,
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("@/lib/ticket/service", () => ({
  createTicket: vi.fn(async () => ({ id: "tkt_1" })),
  addTicketComment: vi.fn(),
  updateTicketStatus: vi.fn(),
}));
vi.mock("@/lib/ticket/transaction", () => ({
  lockTicket: vi.fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
import { ForbiddenError } from "@/lib/errors";
import { assertServerHostAllowedForSession, isLocalHostLiteral } from "@/lib/server/host-address";
import { buildSshParamsFromServer } from "@/lib/ssh/client";
import { __clearDingTalkReplayCacheForTest } from "@/lib/itsm/service-inbound";

const fakeT = ((key: string) => key) as never;

describe("Opus high whole-project audit fixes (Shards A, B & C)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __clearDingTalkReplayCacheForTest();
    mocks.teamCount.mockResolvedValue(0);
    mocks.fileEntryFindFirst.mockResolvedValue(null);
    mocks.userStorageAccessCount.mockResolvedValue(0);
  });

  it("Shard A P2-2 & P2-3: narrows isLocalHostLiteral, fails closed on customer DNS errors, and pins customer SSH hosts", async () => {
    // NAT64 / 6to4 / RFC1918 are NOT local hub host literals
    expect(isLocalHostLiteral("64:ff9b::cb00:7101")).toBe(false);
    expect(isLocalHostLiteral("2002:cb00:7101::1")).toBe(false);
    expect(isLocalHostLiteral("10.0.0.5")).toBe(false);
    expect(isLocalHostLiteral("127.0.0.2")).toBe(true);
    expect(isLocalHostLiteral("::ffff:7f00:1")).toBe(true);

    // Customer host guard fails closed when DNS resolution throws
    mocks.resolveOutboundAddresses.mockRejectedValueOnce(new Error("ENOTFOUND"));
    await expect(
      assertServerHostAllowedForSession("unresolvable-draft.example", { roles: [] }, fakeT),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // Customer-origin server rejects loopback/RFC1918 and pins public IP at SSH build time
    await expect(
      buildSshParamsFromServer({
        id: "srv_1",
        origin: "CUSTOMER",
        operatingSystem: "LINUX",
        managementMode: "DIRECT",
        host: "10.0.0.5",
        port: 22,
        username: "root",
        connectionType: "PASSWORD",
        sshKeyId: null,
        password: "pw",
        hostKeySha256: null,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    mocks.resolveOutboundAddresses.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
    const pinned = await buildSshParamsFromServer({
      id: "srv_2",
      origin: "CUSTOMER",
      operatingSystem: "LINUX",
      managementMode: "DIRECT",
      host: "public-vps.example",
      port: 22,
      username: "root",
      connectionType: "PASSWORD",
      sshKeyId: null,
      password: null,
      hostKeySha256: "SHA256:abc",
    });
    expect(pinned.host).toBe("public-vps.example");
    expect(pinned.connectHost).toBe("93.184.216.34");
    expect(pinned.pinCustomerHost).toBe(true);
  });
});
