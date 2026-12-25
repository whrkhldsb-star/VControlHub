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
import { NotFoundError } from "@/lib/errors";
import { authorizeShareDownload } from "@/lib/share-link/service";
import { __clearDingTalkReplayCacheForTest } from "@/lib/itsm/service-inbound";

describe("Opus high whole-project audit fixes (Shards A, B & C)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __clearDingTalkReplayCacheForTest();
    mocks.teamCount.mockResolvedValue(0);
    mocks.fileEntryFindFirst.mockResolvedValue(null);
    mocks.userStorageAccessCount.mockResolvedValue(0);
  });

  it("Shard A P2-6: denies platform-scoped (teamId=null) share links when creator was demoted to no roles", async () => {
    mocks.shareLinkFindUnique.mockResolvedValueOnce({
      id: "sh_legacy",
      tokenHash: "hash",
      createdBy: "demoted_user",
      teamId: null,
      storageNodeId: "node_legacy",
      path: "secret.zip",
      revokedAt: null,
      expiresAt: null,
      passwordHash: null,
      maxDownloads: null,
      downloadCount: 0,
      agentRootIdentity: null,
      storageNode: {
        id: "node_legacy",
        teamId: null,
        driver: "LOCAL",
        basePath: "/srv/legacy",
        server: null,
      },
    });
    mocks.userFindUnique.mockResolvedValueOnce({
      status: "ACTIVE",
      roles: [],
      teamMembership: null,
    });

    await expect(authorizeShareDownload("legacy-tok", undefined)).rejects.toBeInstanceOf(NotFoundError);
  });
});
