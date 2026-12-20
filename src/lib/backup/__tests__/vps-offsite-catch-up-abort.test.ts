// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The catch-up sweep runs under the backup worker's job lease. When the lease is lost mid-sweep, the upload in
 * flight is cancelled with it and the sweep stops: no further archive is sent, and nothing is recorded, neither a
 * receipt nor a failure, so the next owner of the job starts from the true state.
 */
const mocks = vi.hoisted(() => ({
  pending: vi.fn(),
  record: vi.fn(),
  update: vi.fn(),
  putFile: vi.fn(),
  alert: vi.fn(),
  file: "",
}));

vi.mock("@/lib/db", () => ({
  prisma: { vpsBackupRecord: { findMany: mocks.pending, findUnique: mocks.record, update: mocks.update } },
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({ tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined) }));
vi.mock("@/lib/settings/offsite", () => ({
  loadOffsiteConfig: async () => ({ enabled: true, failureAlertRecipient: "ops@example.test", pathPrefix: "vps-backups" }),
}));
vi.mock("@/lib/storage/offsite/schema", () => ({ validateOffsiteConfigForUse: () => [] }));
vi.mock("@/lib/storage/offsite/s3-client", () => ({ S3Client: class { putFile = mocks.putFile; } }));
vi.mock("@/lib/storage/offsite/destination", () => ({
  offsiteDestination: () => "s3://bucket", readUploadedObject: vi.fn(async () => null), receiptVersionId: () => null,
}));
vi.mock("../vps-backup-artifacts", () => ({
  resolveVpsBackupFilePath: () => mocks.file,
  buildPortableLocalPath: (serverId: string, id: string) => `storage/vps-backups/${serverId}/${id}.tar.gz`,
}));
vi.mock("../offsite-uploader", () => ({ sendOffsiteFailureAlert: mocks.alert }));

const { retryPendingVpsOffsiteUploads } = await import("../vps-backup-offsite");

describe("the VPS offsite catch-up", () => {
  let dir: string;
  beforeEach(async () => {
    vi.clearAllMocks();
    dir = await mkdtemp(path.join(tmpdir(), "vch-vps-offsite-abort-"));
    mocks.file = path.join(dir, "backup.tar.gz");
    await writeFile(mocks.file, "archive");
    const ids = ["rec-1", "rec-2", "rec-3"];
    mocks.pending.mockResolvedValueOnce(ids.map((id, i) => ({ id, createdAt: new Date(i) }))).mockResolvedValue([]);
    mocks.record.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      id: where.id, serverId: "srv", backupType: "files", status: "COMPLETED", localPath: "storage/vps-backups/srv/a.tar.gz",
      checksumSha256: "abc", offsiteKey: null, offsiteSize: null,
    }));
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("stops at a lost lease: the upload in flight is cancelled, no later archive is sent and nothing is recorded", async () => {
    const lease = new AbortController();
    mocks.putFile.mockImplementationOnce(async (_key: string, _file: string, _type: string, _checksum: string, signal?: AbortSignal) => {
      expect(signal).toBe(lease.signal);
      lease.abort(new Error("job lease lost"));
      signal!.throwIfAborted();
    });
    await expect(retryPendingVpsOffsiteUploads({ signal: lease.signal })).rejects.toThrow("job lease lost");
    expect(mocks.putFile).toHaveBeenCalledOnce();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it("sends nothing once the lease is already gone", async () => {
    const lease = new AbortController();
    lease.abort(new Error("job lease lost"));
    await expect(retryPendingVpsOffsiteUploads({ signal: lease.signal })).rejects.toThrow("job lease lost");
    expect(mocks.putFile).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("uploads every pending archive and records each receipt while the lease holds", async () => {
    mocks.putFile.mockResolvedValue({ versionId: null });
    await expect(retryPendingVpsOffsiteUploads({ signal: new AbortController().signal })).resolves.toMatchObject({ observed: 3, uploaded: 3, failed: 0 });
    expect(mocks.update).toHaveBeenCalledTimes(3);
  });
});
