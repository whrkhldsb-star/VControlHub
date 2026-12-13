// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pruneOffsiteObjects } from "@/lib/backup/offsite-retention";
import { platformOffsiteDestination } from "@/lib/backup/service-types";
import { PLATFORM_RECEIPT_PREFIX } from "@/lib/settings/internal-keys";

const mocks = vi.hoisted(() => ({
  list: vi.fn(), del: vi.fn(), receipts: vi.fn(), vpsRecords: vi.fn(), vpsExpire: vi.fn(), receiptExpire: vi.fn(), backupExpire: vi.fn(),
}));
vi.mock("@/lib/db", () => {
  const tx = {
    offsiteBackupPendingDeletion: { upsert: async ({ create }: { create: Record<string, unknown> }) => ({ id: "intent", ...create }) },
    vpsBackupRecord: { updateMany: mocks.vpsExpire },
    setting: { deleteMany: mocks.receiptExpire },
    backupRecord: { updateMany: mocks.backupExpire },
  };
  return { prisma: {
    setting: { findMany: mocks.receipts, deleteMany: async () => ({ count: 0 }) },
    backupRecord: { findMany: async () => [] },
    vpsBackupRecord: { findMany: mocks.vpsRecords },
    offsiteBackupPendingDeletion: { findMany: async () => [], deleteMany: async () => ({ count: 1 }) },
    $transaction: async (work: (client: typeof tx) => Promise<unknown>) => work(tx),
  } };
});
vi.mock("@/lib/storage/offsite/schema", () => ({ validateOffsiteConfigForUse: () => [] }));
vi.mock("@/lib/settings/offsite", () => ({
  loadOffsiteConfig: () => ({ enabled: true, retentionDays: 7, pathPrefix: "vch/", provider: "s3", endpoint: "https://s3.test", region: "r", bucket: "b" }),
}));
vi.mock("@/lib/storage/offsite/s3-client", async load => ({
  ...await load<typeof import("@/lib/storage/offsite/s3-client")>(),
  S3Client: class { listObjects = mocks.list; deleteObject = mocks.del; headObject = vi.fn(); },
}));

const NOW = new Date("2026-10-20T00:00:00Z");
const DESTINATION = JSON.stringify(["s3", "https://s3.test", "r", "b"]);
const object = (key: string, lastModified = "2026-01-01T00:00:00.000Z", size = 42) => ({ key, size, etag: `etag-${key}`, lastModified });
const deletedKeys = () => mocks.del.mock.calls.map(([key]) => key).sort();
/** The newest offsite copy per server and backup type, as the protection query returns it. */
const newestVpsCopies = (rows: Array<{ offsiteKey: string; offsiteVersionId: string | null }>) =>
  mocks.vpsRecords.mockImplementation(async ({ distinct }: { distinct?: string[] }) => (distinct ? rows : []));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.receipts.mockResolvedValue([]);
  mocks.vpsRecords.mockResolvedValue([]);
  mocks.vpsExpire.mockResolvedValue({ count: 1 });
  mocks.receiptExpire.mockResolvedValue({ count: 1 });
  mocks.backupExpire.mockResolvedValue({ count: 1 });
  mocks.del.mockResolvedValue("deleted");
});

describe("offsite retention selection", () => {
  it("skips unrepresentable listed keys before expiring references or choosing the newest recovery bundle", async () => {
    mocks.list.mockResolvedValueOnce({ objects: [
      object("vch/./a.gz"), object("vch/recovery/../b.gz", "2026-03-01T00:00:00.000Z"),
      object("vch/recovery/keep.gz"), object("vch/archive..gz"),
    ] });
    const summary = await pruneOffsiteObjects({ now: NOW });
    expect(summary.errors).toHaveLength(2);
    // "../b.gz" is newer but unrepresentable, so "keep.gz" stays the newest bundle and is kept.
    expect(deletedKeys()).toEqual(["vch/archive..gz"]);
    expect(summary).toMatchObject({ deleted: 1, listed: 4 });
    expect(mocks.vpsExpire).toHaveBeenCalledTimes(1);
  });

  it.each([null, "null"])("protects the newest offsite copy with stored version %j, however old", async versionId => {
    mocks.receipts.mockResolvedValue([{ key: `${PLATFORM_RECEIPT_PREFIX}r2`, value: JSON.stringify({
      destination: platformOffsiteDestination({ endpoint: "https://s3.test", bucket: "b" }), key: "vch/2026-01-02/b-database.gz", type: "DATABASE", versionId, uploadedAt: "2026-01-02T00:00:00.000Z",
    }) }]);
    newestVpsCopies([{ offsiteKey: "vch/srv/full-c.tar.gz", offsiteVersionId: versionId }]);
    mocks.list.mockResolvedValueOnce({ objects: [
      object("vch/2026-01-01/a-database.gz"), object("vch/2026-01-02/b-database.gz"), object("vch/srv/full-c.tar.gz"),
    ] });
    const summary = await pruneOffsiteObjects({ now: NOW });
    expect(deletedKeys()).toEqual(["vch/2026-01-01/a-database.gz"]);
    expect(summary.deleted).toBe(1);
  });

  it("expires the references to an object it deletes, keeping its size for catch-up", async () => {
    mocks.list.mockResolvedValueOnce({ objects: [object("vch/2026-01-01/a-database.gz")] });
    await pruneOffsiteObjects({ now: NOW });
    expect(mocks.vpsExpire).toHaveBeenCalledWith({
      where: { offsiteKey: "vch/2026-01-01/a-database.gz", offsiteDestination: DESTINATION, offsiteUploadedAt: { lt: new Date("2026-10-13T00:00:00Z") },
        OR: [{ offsiteVersionId: null }, { offsiteVersionId: { in: ["null", ""] } }] },
      data: { offsiteKey: null, offsiteUploadedAt: null, offsiteSize: "42", offsiteVersionId: null },
    });
    expect(mocks.del).toHaveBeenCalledWith("vch/2026-01-01/a-database.gz", null, "etag-vch/2026-01-01/a-database.gz");
  });

  it("requires a listed identity for historic platform and VPS null-version receipts", async () => {
    const platformKey = "vch/old-database.gz";
    const vpsKey = "vch/old-vps.gz";
    const receipts = [platformKey, "vch/newer-database.gz"].map((key, index) => ({
      key: PLATFORM_RECEIPT_PREFIX + index,
      value: JSON.stringify({ destination: platformOffsiteDestination({ endpoint: "https://s3.test", bucket: "b" }),
        versionId: "null", type: "DATABASE", key, uploadedAt: `2026-01-0${index + 1}T00:00:00.000Z` }),
    }));
    mocks.receipts.mockResolvedValue(receipts);
    mocks.vpsRecords.mockImplementation(async ({ select }) => select.id ? [{ id: "old", offsiteKey: vpsKey, offsiteVersionId: "null" }] : []);
    mocks.list.mockResolvedValueOnce({ objects: [] }).mockResolvedValueOnce({ objects: [object(platformKey), object(vpsKey)] });
    expect(await pruneOffsiteObjects({ now: NOW })).toMatchObject({ deleted: 0 });
    expect(mocks.del).not.toHaveBeenCalled();
    expect(mocks.receiptExpire).not.toHaveBeenCalled();
    expect(mocks.vpsExpire).not.toHaveBeenCalled();
    expect(await pruneOffsiteObjects({ now: NOW })).toMatchObject({ deleted: 2, deletedVersions: 0, errors: [] });
    expect(mocks.receiptExpire).toHaveBeenCalledWith({ where: receipts[0] });
    for (const key of [platformKey, vpsKey]) expect(mocks.del).toHaveBeenCalledWith(key, null, object(key).etag);
  });

  it("counts a delete that only hides the current object as deleted and hidden", async () => {
    mocks.list.mockResolvedValueOnce({ objects: [object("vch/legacy")] });
    mocks.del.mockResolvedValueOnce("hidden");
    expect(await pruneOffsiteObjects({ now: NOW })).toMatchObject({ deleted: 1, deletedVersions: 0, hiddenCurrent: 1, errors: [] });
  });

  it("keeps the object for a retry when expiring its references fails", async () => {
    mocks.list.mockResolvedValueOnce({ objects: [object("vch/old", "2026-01-01T00:00:00.000Z", 0)] });
    mocks.vpsExpire.mockRejectedValueOnce(new Error("database unavailable"));
    const summary = await pruneOffsiteObjects({ now: NOW });
    expect(summary).toMatchObject({ deleted: 0, errors: ["vch/old: database unavailable"] });
    expect(mocks.del).not.toHaveBeenCalled();
  });

  it("keeps the newest disaster-recovery bundle even when every one is past the retention window", async () => {
    mocks.list.mockResolvedValueOnce({ objects: [
      object("vch/recovery/old-1.tar.gz"), object("vch/recovery/newest-2.tar.gz", "2026-03-01T00:00:00.000Z"),
      object("vch/recovery/old-3.tar.gz", "2026-02-01T00:00:00.000Z"),
    ] });
    const summary = await pruneOffsiteObjects({ now: NOW });
    expect(summary.deleted).toBe(2);
    expect(deletedKeys()).toEqual(["vch/recovery/old-1.tar.gz", "vch/recovery/old-3.tar.gz"]);
  });

  it("lets old recovery bundles go once a newer one is inside the window", async () => {
    mocks.list.mockResolvedValueOnce({ objects: [object("vch/recovery/old-1.tar.gz"), object("vch/recovery/fresh.tar.gz", "2026-10-19T00:00:00.000Z")] });
    await pruneOffsiteObjects({ now: NOW });
    expect(deletedKeys()).toEqual(["vch/recovery/old-1.tar.gz"]);
  });
});
