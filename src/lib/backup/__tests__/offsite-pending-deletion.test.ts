// @vitest-environment node
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pruneOffsiteObjects } from "@/lib/backup/offsite-retention";

const mocks = vi.hoisted(() => ({
  list: vi.fn(), head: vi.fn(), del: vi.fn(), receipts: vi.fn(), pending: vi.fn(), retire: vi.fn(), upsert: vi.fn(),
  legacy: vi.fn(), vpsRecords: vi.fn(), vpsExpire: vi.fn(), events: [] as string[], inTransaction: false,
}));
vi.mock("@/lib/db", () => {
  const tx = {
    offsiteBackupPendingDeletion: { upsert: mocks.upsert },
    vpsBackupRecord: { updateMany: mocks.vpsExpire },
    setting: { deleteMany: vi.fn(async () => ({ count: 1 })) },
    backupRecord: { updateMany: vi.fn(async () => ({ count: 1 })) },
  };
  return { prisma: {
    setting: { findMany: mocks.receipts, deleteMany: mocks.legacy },
    backupRecord: { findMany: async () => [] },
    vpsBackupRecord: { findMany: mocks.vpsRecords },
    offsiteBackupPendingDeletion: { findMany: mocks.pending, deleteMany: mocks.retire },
    $transaction: async (work: (client: typeof tx) => Promise<unknown>) => {
      mocks.inTransaction = true;
      try { return await work(tx); } finally { mocks.inTransaction = false; mocks.events.push("commit"); }
    },
  } };
});
vi.mock("@/lib/storage/offsite/schema", () => ({ validateOffsiteConfigForUse: () => [] }));
vi.mock("@/lib/settings/offsite", () => ({
  loadOffsiteConfig: () => ({ enabled: true, retentionDays: 30, pathPrefix: "backup/", provider: "s3", endpoint: "https://s3.test", region: "us-east-1", bucket: "b" }),
}));
vi.mock("@/lib/storage/offsite/s3-client", async load => ({ ...await load<typeof import("@/lib/storage/offsite/s3-client")>(), S3Client: class { headObject = mocks.head; listObjects = mocks.list; deleteObject = mocks.del; } }));

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const target = sha(JSON.stringify(["s3", "https://s3.test", "us-east-1", "b"]));
const old = { key: "backup/daily", size: 42, etag: "old", lastModified: "2020-01-01T00:00:00.000Z" };
const intent = (overrides: Record<string, unknown> = {}) => ({
  id: "intent-1", intentKey: `${target}.${sha(old.key)}`, objectKey: old.key,
  sizeBytes: BigInt(42), etag: "old", lastModified: new Date(old.lastModified), ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.events.length = 0;
  mocks.receipts.mockResolvedValue([]);
  mocks.pending.mockResolvedValue([]);
  mocks.vpsRecords.mockResolvedValue([]);
  mocks.retire.mockResolvedValue({ count: 1 });
  mocks.legacy.mockResolvedValue({ count: 0 });
  mocks.list.mockResolvedValue({ objects: [] });
});

describe("pending unversioned offsite deletions", () => {
  it("retires a historical null-version intent without replaying it against a replacement", async () => {
    mocks.pending.mockResolvedValueOnce([{
      id: "ambiguous", intentKey: `${target}.${sha(old.key)}.${sha("null")}`, objectKey: old.key, versionId: "null",
    }]);
    mocks.list.mockResolvedValue({ objects: [{ ...old, etag: "replacement" }] });
    expect(await pruneOffsiteObjects({ now: new Date("2025-01-01") })).toMatchObject({ deleted: 0, errors: [] });
    expect(mocks.retire).toHaveBeenCalledWith({ where: { id: "ambiguous" } });
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.del).not.toHaveBeenCalled();
  });

  it.each(["replacement", "absent", "protected by extended retention", "without identity"])("retires a %s intent without issuing DELETE", async scenario => {
    mocks.pending.mockImplementation(async ({ where }: { where: { versionId: unknown } }) =>
      where.versionId === null ? [intent(scenario === "without identity" ? { etag: null } : {})] : []);
    mocks.head.mockResolvedValue(scenario === "absent" ? null : scenario === "replacement" ? { ...old, lastModified: "2024-01-01T00:00:00.000Z" } : old);
    // Even a stale listing after HEAD cannot authorize the old intent again.
    mocks.list.mockResolvedValue({ objects: [old] });
    expect(await pruneOffsiteObjects({ now: new Date(scenario === "protected by extended retention" ? "2020-01-10" : "2025-01-01") })).toMatchObject({ deleted: 0, errors: [] });
    expect(mocks.retire).toHaveBeenCalledWith({ where: { id: "intent-1" } });
    expect(mocks.del).not.toHaveBeenCalled();
    expect(mocks.pending.mock.calls[0]![0].where).toMatchObject({ destination: target });
  });

  it("records the object identity and deletes only after the expiry committed", async () => {
    mocks.vpsRecords.mockImplementation(async ({ select }) =>
      select.id ? [{ id: "older", offsiteKey: old.key, offsiteVersionId: null, offsiteUploadedAt: new Date(old.lastModified) }] : []);
    mocks.list.mockResolvedValue({ objects: [old] });
    mocks.upsert.mockImplementation(async ({ create }: { create: Record<string, unknown> }) => ({ id: "fresh", ...create }));
    mocks.del.mockImplementation(async () => { mocks.events.push(mocks.inTransaction ? "delete in transaction" : "delete"); return "deleted"; });
    expect(await pruneOffsiteObjects({ now: new Date("2025-01-01") })).toMatchObject({ deleted: 1, errors: [] });
    expect(mocks.upsert.mock.calls[0]![0].create).toEqual({
      destination: target, intentKey: `${target}.${sha(old.key)}`, objectKey: old.key,
      sizeBytes: BigInt(42), etag: "old", lastModified: new Date(old.lastModified),
    });
    expect(mocks.events).toEqual(["commit", "delete"]);
    expect(mocks.del).toHaveBeenCalledWith(old.key, null, "old");
    expect(mocks.retire).toHaveBeenCalledWith({ where: { id: "fresh" } });
    // Intents an older release kept in settings are dropped: their objects are listed again.
    expect(mocks.legacy).toHaveBeenCalledWith({ where: { key: { startsWith: `backup-prune.pending.${target}.` } } });
  });
});

describe("versioned offsite deletions", () => {
  const record = { id: "vps-1", offsiteKey: "backup/vps-1.tar", offsiteVersionId: "v1" };

  it("calls S3 only after the expiry and its intent committed, and keeps the intent when S3 fails", async () => {
    // The newest copy per server is protected; this record is an older one the retention query returns.
    let served = false;
    mocks.vpsRecords.mockImplementation(async ({ select }: { select: { id?: boolean } }) => {
      if (!select.id || served) return [];
      served = true;
      return [record];
    });
    mocks.vpsExpire.mockResolvedValue({ count: 1 });
    mocks.upsert.mockImplementation(async ({ create }: { create: Record<string, unknown> }) => ({ id: "version-intent", ...create }));
    mocks.del.mockImplementation(async () => {
      mocks.events.push(mocks.inTransaction ? "delete in transaction" : "delete");
      throw new Error("acknowledgement lost");
    });
    const summary = await pruneOffsiteObjects({ now: new Date("2025-01-01") });
    expect(summary.errors).toEqual([`${record.offsiteKey}: acknowledgement lost`]);
    expect(mocks.events).toEqual(["commit", "delete"]);
    expect(mocks.upsert.mock.calls[0]![0].create).toEqual({
      destination: target, intentKey: `${target}.${sha(record.offsiteKey)}.${sha("v1")}`, backupRecordId: "vps-1",
      objectKey: record.offsiteKey, versionId: "v1",
    });
    expect(mocks.retire).not.toHaveBeenCalledWith({ where: { id: "version-intent" } });
  });

  it("finishes a pending version deletion on the next run without touching the ledger", async () => {
    mocks.pending.mockImplementation(async ({ where }: { where: { versionId: unknown } }) => where.versionId === null ? [] : [{
      id: "version-intent", intentKey: `${target}.${sha(record.offsiteKey)}.${sha("v1")}`, objectKey: record.offsiteKey, versionId: "v1",
    }]);
    mocks.del.mockResolvedValue("deleted");
    expect(await pruneOffsiteObjects({ now: new Date("2025-01-01") })).toMatchObject({ deleted: 1, deletedVersions: 1, errors: [] });
    expect(mocks.del).toHaveBeenCalledWith(record.offsiteKey, "v1");
    expect(mocks.retire).toHaveBeenCalledWith({ where: { id: "version-intent" } });
    expect(mocks.vpsExpire).not.toHaveBeenCalled();
  });

  it("leaves an intent for a key outside the configured prefix untouched", async () => {
    mocks.pending.mockImplementation(async ({ where }: { where: { versionId: unknown } }) => where.versionId === null ? [] : [{
      id: "elsewhere", intentKey: `${target}.${sha("other/x")}.${sha("v1")}`, objectKey: "other/x", versionId: "v1",
    }]);
    expect(await pruneOffsiteObjects({ now: new Date("2025-01-01") })).toMatchObject({ deleted: 0, errors: [] });
    expect(mocks.del).not.toHaveBeenCalled();
    expect(mocks.retire).not.toHaveBeenCalled();
  });
});
