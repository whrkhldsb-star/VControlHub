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
const bundle = (day: number) => `vch/recovery/vch_full_2026010${day}_060000-${"a".repeat(64)}.tar.gz`;
const managedVps = (key: string) => mocks.vpsRecords.mockImplementation(async ({ select }) =>
  select.id ? [{ id: "older", offsiteKey: key, offsiteVersionId: null, offsiteUploadedAt: new Date("2026-01-02") }] : []);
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
      object(bundle(1)), object("vch/archive..gz"), object("vch/recovery/notes.txt", "2026-04-01T00:00:00.000Z"),
    ] });
    const summary = await pruneOffsiteObjects({ now: NOW });
    expect(summary.errors).toHaveLength(2);
    expect(deletedKeys()).toEqual([]);
    expect(summary).toMatchObject({ deleted: 0, listed: 5 });
    expect(mocks.vpsExpire).not.toHaveBeenCalled();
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
    expect(deletedKeys()).toEqual([]);
    expect(summary.deleted).toBe(0);
  });

  it("expires the references to an object it deletes, keeping its size for catch-up", async () => {
    managedVps("vch/2026-01-01/a-database.gz");
    mocks.list.mockResolvedValueOnce({ objects: [object("vch/2026-01-01/a-database.gz")] });
    await pruneOffsiteObjects({ now: NOW });
    expect(mocks.vpsExpire).toHaveBeenCalledWith({
      where: { offsiteKey: "vch/2026-01-01/a-database.gz", offsiteDestination: DESTINATION, offsiteUploadedAt: { lt: new Date("2026-10-13T00:00:00Z") },
        OR: [{ offsiteVersionId: null }, { offsiteVersionId: { in: ["null", ""] } }] },
      data: { offsiteKey: null, offsiteUploadedAt: null, offsiteSize: "42", offsiteVersionId: null, offsiteEtag: null, offsiteModifiedAt: null },
    });
    expect(mocks.del).toHaveBeenCalledWith("vch/2026-01-01/a-database.gz", null, "etag-vch/2026-01-01/a-database.gz");
  });

  it("recognises an upload by what the store reported for it, whichever clock is behind", async () => {
    const destination = platformOffsiteDestination({ endpoint: "https://s3.test", bucket: "b" });
    // The store dated both uploads an hour after this host recorded them.
    const stored = "2026-01-02T01:00:00.000Z";
    mocks.receipts.mockResolvedValue([
      { key: PLATFORM_RECEIPT_PREFIX + "old", value: JSON.stringify({ destination, key: "vch/platform", versionId: null, type: "FULL",
        etag: "etag-vch/platform", uploadedAt: "2026-01-02T00:00:00.000Z", modifiedAt: stored }) },
      { key: PLATFORM_RECEIPT_PREFIX + "new", value: JSON.stringify({ destination, key: "vch/latest", versionId: null, type: "FULL",
        etag: "latest", uploadedAt: "2026-01-03T00:00:00.000Z" }) },
    ]);
    const vps = (key: string, etag: string) => ({ id: key, offsiteKey: key, offsiteVersionId: null, offsiteUploadedAt: new Date("2026-01-02"),
      offsiteSize: "42", offsiteEtag: etag, offsiteModifiedAt: new Date(stored) });
    mocks.vpsRecords.mockImplementation(async ({ select }) => select.id ? [vps("vch/vps", "etag-vch/vps"), vps("vch/replaced", "original")] : []);
    mocks.list.mockResolvedValueOnce({ objects: [
      object("vch/platform", stored), object("vch/vps", "2026-01-02T01:00:00.730Z"),
      // Same size and an earlier date than the receipt's upload time: only the ETag tells it is another object.
      object("vch/replaced", "2026-01-01T00:00:00.000Z"),
    ] });
    expect(await pruneOffsiteObjects({ now: NOW })).toMatchObject({ deleted: 2, errors: [] });
    expect(deletedKeys()).toEqual(["vch/platform", "vch/vps"]);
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
    mocks.vpsRecords.mockImplementation(async ({ select }) => select.id ? [{ id: "old", offsiteKey: vpsKey, offsiteVersionId: "null", offsiteUploadedAt: new Date("2026-01-02") }] : []);
    mocks.list.mockResolvedValueOnce({ objects: [] }).mockResolvedValueOnce({ objects: [object(platformKey), object(vpsKey)] });
    expect(await pruneOffsiteObjects({ now: NOW })).toMatchObject({ deleted: 0 });
    expect(mocks.del).not.toHaveBeenCalled();
    expect(mocks.receiptExpire).not.toHaveBeenCalled();
    expect(mocks.vpsExpire).not.toHaveBeenCalled();
    expect(await pruneOffsiteObjects({ now: NOW })).toMatchObject({ deleted: 2, deletedVersions: 0, errors: [] });
    expect(mocks.receiptExpire).toHaveBeenCalledWith({ where: receipts[0] });
    for (const key of [platformKey, vpsKey]) expect(mocks.del).toHaveBeenCalledWith(key, null, object(key).etag);
  });

  it("keeps replacements already present when retention first sees unversioned uploads", async () => {
    const destination = platformOffsiteDestination({ endpoint: "https://s3.test", bucket: "b" });
    mocks.receipts.mockResolvedValue(["vch/platform", "vch/latest"].map((key, i) => ({
      key: PLATFORM_RECEIPT_PREFIX + i,
      value: JSON.stringify({ destination, key, versionId: null, type: "FULL", etag: "original", uploadedAt: `2026-01-0${i + 1}T00:00:00.000Z` }),
    })));
    mocks.vpsRecords.mockImplementation(async ({ select }) => select.id ? ["vch/changed", "vch/larger"].map(key => ({
      id: key, offsiteKey: key, offsiteVersionId: null, offsiteUploadedAt: new Date("2026-01-02"), offsiteSize: "42",
    })) : []);
    mocks.list.mockResolvedValueOnce({ objects: [
      object("vch/platform"), object("vch/changed", "2026-02-01T00:00:00Z"), object("vch/larger", undefined, 43),
    ] });
    expect(await pruneOffsiteObjects({ now: NOW })).toMatchObject({ deleted: 0 });
    expect(mocks.receiptExpire).not.toHaveBeenCalled();
    expect(mocks.vpsExpire).not.toHaveBeenCalled();
    expect(mocks.del).not.toHaveBeenCalled();
  });

  it("counts a delete that only hides the current object as deleted and hidden", async () => {
    managedVps("vch/legacy");
    mocks.list.mockResolvedValueOnce({ objects: [object("vch/legacy")] });
    mocks.del.mockResolvedValueOnce("hidden");
    expect(await pruneOffsiteObjects({ now: NOW })).toMatchObject({ deleted: 1, deletedVersions: 0, hiddenCurrent: 1, errors: [] });
  });

  it("keeps the object for a retry when expiring its references fails", async () => {
    managedVps("vch/old");
    mocks.list.mockResolvedValueOnce({ objects: [object("vch/old", "2026-01-01T00:00:00.000Z", 0)] });
    mocks.vpsExpire.mockRejectedValueOnce(new Error("database unavailable"));
    const summary = await pruneOffsiteObjects({ now: NOW });
    expect(summary).toMatchObject({ deleted: 0, errors: ["vch/old: database unavailable"] });
    expect(mocks.del).not.toHaveBeenCalled();
  });

  it("keeps the newest disaster-recovery bundle even when every one is past the retention window", async () => {
    mocks.list.mockResolvedValueOnce({ objects: [
      object(bundle(1)), object(bundle(3), "2026-03-01T00:00:00.000Z"),
      object(bundle(2), "2026-02-01T00:00:00.000Z"),
    ] });
    const summary = await pruneOffsiteObjects({ now: NOW });
    expect(summary.deleted).toBe(2);
    expect(deletedKeys()).toEqual([bundle(1), bundle(2)]);
  });

  it("lets old recovery bundles go once a newer one is inside the window", async () => {
    mocks.list.mockResolvedValueOnce({ objects: [object(bundle(1)), object(bundle(2), "2026-10-19T00:00:00.000Z")] });
    await pruneOffsiteObjects({ now: NOW });
    expect(deletedKeys()).toEqual([bundle(1)]);
  });
});
