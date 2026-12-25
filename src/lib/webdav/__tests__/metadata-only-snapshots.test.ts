import { Readable } from "node:stream";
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

vi.mock("@/lib/storage", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/storage")>(),
  statBackingObject: mocks.statBackingObject,
  streamStorageFile: mocks.streamStorageFile,
  assertUploadDiskReserve: mocks.assertUploadDiskReserve,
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
import { BusinessError } from "@/lib/errors";
import { openRepresentation } from "@/lib/webdav/representation";
import { __clearDingTalkReplayCacheForTest } from "@/lib/itsm/service-inbound";

describe("Opus high whole-project audit fixes (Shards A, B & C)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __clearDingTalkReplayCacheForTest();
    mocks.teamCount.mockResolvedValue(0);
    mocks.fileEntryFindFirst.mockResolvedValue(null);
    mocks.userStorageAccessCount.mockResolvedValue(0);
  });

  it("Shard B P2-1: WebDAV metadataOnly skips full SFTP file copy and bounds concurrent remote snapshots", async () => {
    const sftpNode = {
      id: "node_sftp",
      driver: "SFTP",
      basePath: "/srv/data",
    } as never;

    mocks.statBackingObject.mockResolvedValueOnce({
      size: 1024 * 1024 * 1024,
      lastModifiedMs: 1_700_000_000_000,
      isDirectory: false,
    });

    const meta = await openRepresentation(sftpNode, "huge.iso", { metadataOnly: true, actorId: "u1" });
    expect(mocks.streamStorageFile).not.toHaveBeenCalled();
    expect(meta.size).toBe(1024 * 1024 * 1024);
    expect(meta.etag).toMatch(/^W\/"[a-f0-9]{64}"$/);
    await meta.close();

    // Concurrent full snapshots per user are capped at 2
    const gates: Array<() => void> = [];
    let notifyBothEntered!: () => void;
    const bothEntered = new Promise<void>((resolve) => {
      notifyBothEntered = resolve;
    });
    mocks.streamStorageFile.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        gates.push(resolve);
        if (gates.length === 2) notifyBothEntered();
      });
      return {
        size: 4,
        stream: Readable.from([Buffer.from("test")]),
        close: () => undefined,
      };
    });

    const p1 = openRepresentation(sftpNode, "a.bin", { actorId: "u_burst" });
    const p2 = openRepresentation(sftpNode, "b.bin", { actorId: "u_burst" });
    await bothEntered;
    await expect(openRepresentation(sftpNode, "c.bin", { actorId: "u_burst" })).rejects.toMatchObject({
      status: 429,
    });
    expect(BusinessError).toBeDefined();

    // Release pending snapshots and clean up
    for (const release of gates) release();
    const [r1, r2] = await Promise.all([p1, p2]);
    await r1.close();
    await r2.close();
  });
});
