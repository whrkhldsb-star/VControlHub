import { readFile } from "node:fs/promises";
import path from "node:path";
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
import { __clearDingTalkReplayCacheForTest } from "@/lib/itsm/service-inbound";

describe("Opus high whole-project audit fixes (Shards A, B & C)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __clearDingTalkReplayCacheForTest();
    mocks.teamCount.mockResolvedValue(0);
    mocks.fileEntryFindFirst.mockResolvedValue(null);
    mocks.userStorageAccessCount.mockResolvedValue(0);
  });

  it("Shard A P2-5: docker-compose.docker-socket.yml sets group_add for non-root node user", async () => {
    const override = await readFile(path.resolve("docker-compose.docker-socket.yml"), "utf8");
    expect(override).toContain("group_add:");
    expect(override).toContain("DOCKER_GID");
  });
});
