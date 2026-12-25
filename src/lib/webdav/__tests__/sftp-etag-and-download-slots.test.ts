import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveOutboundAddresses: vi.fn(),
  statBackingObject: vi.fn(),
  streamStorageFile: vi.fn(),
  assertUploadDiskReserve: vi.fn(async () => undefined),
  storageNodeFindFirst: vi.fn(),
  userStorageAccessFindMany: vi.fn(),
  fileEntryAggregate: vi.fn(),
  fileEntryFindFirst: vi.fn(),
  serverFindUnique: vi.fn(),
  serverUpdateMany: vi.fn(),
}));

vi.mock("@/lib/security/outbound-dns", () => ({
  resolveOutboundAddresses: mocks.resolveOutboundAddresses,
}));
vi.mock("@/lib/storage", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/storage")>(),
  statBackingObject: mocks.statBackingObject,
  streamStorageFile: mocks.streamStorageFile,
  assertUploadDiskReserve: mocks.assertUploadDiskReserve,
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    storageNode: { findFirst: mocks.storageNodeFindFirst },
    userStorageAccess: { findMany: mocks.userStorageAccessFindMany },
    fileEntry: { aggregate: mocks.fileEntryAggregate, findFirst: mocks.fileEntryFindFirst },
    server: { findUnique: mocks.serverFindUnique, updateMany: mocks.serverUpdateMany },
  },
}));
import {
  __getWebDavSnapshotMetricsForTest,
  openRepresentation,
  putConditionsPass,
} from "@/lib/webdav/representation";

describe("Deep 4-shard Opus high audit remediation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("S1-P2-1 + S1-P2-2: WebDAV SFTP ETag matches across PROPFIND/HEAD/GET, releases download slot before close, and caps per-team concurrency", async () => {
    const sftpNode = { id: "node_sftp", driver: "SFTP", basePath: "/srv/data", teamId: "team_a" } as never;
    const mtimeMs = 1_700_000_000_000;
    mocks.statBackingObject.mockResolvedValueOnce({ size: 5, lastModifiedMs: mtimeMs, isDirectory: false });
    const meta = await openRepresentation(sftpNode, "doc.txt", { metadataOnly: true, actorId: "u1", teamId: "team_a" });

    mocks.streamStorageFile.mockResolvedValueOnce({
      size: 5,
      lastModifiedMs: mtimeMs,
      stream: Readable.from([Buffer.from("hello")]),
      close: () => undefined,
    });
    const full = await openRepresentation(sftpNode, "doc.txt", { actorId: "u1", teamId: "team_a" });
    try {
      expect(meta.etag).toMatch(/^W\/"[a-f0-9]{64}"$/);
      expect(full.etag).toBe(meta.etag);
      expect(putConditionsPass(new Headers({ "if-match": meta.etag }), true, full.etag)).toBe(false);
      expect(putConditionsPass(new Headers({ "if-match": "*" }), true, full.etag)).toBe(true);
      expect(putConditionsPass(new Headers({ "if-none-match": meta.etag }), true, full.etag)).toBe(false);
      // Download concurrency slot was already released when the temp file finished downloading,
      // while reservedSnapshotBytes stays tracked until close() unlinks the temp file.
      const metricsWhileOpen = __getWebDavSnapshotMetricsForTest();
      expect(metricsWhileOpen.activeSnapshots).toBe(0);
      expect(metricsWhileOpen.reservedSnapshotBytes).toBe(5);
    } finally {
      await full.close();
      await meta.close();
    }
    expect(__getWebDavSnapshotMetricsForTest().reservedSnapshotBytes).toBe(0);

    // Per-team cap (3 concurrent downloads across distinct users in the same team)
    const gates: Array<() => void> = [];
    let notifyThree!: () => void;
    const threeEntered = new Promise<void>((resolve) => { notifyThree = resolve; });
    mocks.streamStorageFile.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        gates.push(resolve);
        if (gates.length === 3) notifyThree();
      });
      return { size: 4, lastModifiedMs: mtimeMs, stream: Readable.from([Buffer.from("data")]), close: () => undefined };
    });
    const d1 = openRepresentation(sftpNode, "1.bin", { actorId: "u1", teamId: "team_a" });
    const d2 = openRepresentation(sftpNode, "2.bin", { actorId: "u2", teamId: "team_a" });
    const d3 = openRepresentation(sftpNode, "3.bin", { actorId: "u3", teamId: "team_a" });
    await threeEntered;
    await expect(openRepresentation(sftpNode, "4.bin", { actorId: "u4", teamId: "team_a" })).rejects.toMatchObject({ status: 429 });
    for (const release of gates) release();
    for (const rep of await Promise.all([d1, d2, d3])) await rep.close();
  });
});
