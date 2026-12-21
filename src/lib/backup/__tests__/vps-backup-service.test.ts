import { describe, expect, it, vi, beforeEach } from "vitest";
import { Readable } from "node:stream";
import { existsSync, mkdirSync, readFileSync, statSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { tmpdir } from "node:os";

import { ConflictError } from "@/lib/errors";
import { config } from "@/lib/config/env";
import type { OffsiteConfig } from "@/lib/settings/offsite-schema";

const offsiteMocks = vi.hoisted(() => ({
  // Default matches the real disabled-config behaviour so existing run tests
  // keep skipping the best-effort offsite step.
  loadConfig: vi.fn(async (): Promise<Record<string, unknown>> => ({ enabled: false, failureAlertRecipient: null })),
  deleteObject: vi.fn(),
  headObject: vi.fn(),
  putFile: vi.fn(),
  constructedWith: [] as Array<Record<string, unknown>>,
}));

/** Complete enabled S3 config — every field of OffsiteConfig is required at use time. */
const ENABLE_OFFSITE_CONFIG: OffsiteConfig = {
  enabled: true,
  provider: "s3",
  endpoint: "https://s3.example.com",
  region: "us-east-1",
  bucket: "backups",
  accessKeyId: "ak",
  secretAccessKey: "sk",
  pathPrefix: "vps-backups/",
  dailyWindowHour: 2,
  retentionDays: 30,
  failureAlertRecipient: "",
};

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  findUnique: vi.fn(),
  updateMany: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  findMany: vi.fn(),
  delete: vi.fn(),
  deleteMany: vi.fn(),
  execRemoteCommand: vi.fn(),
  buildSshParamsFromServer: vi.fn(),
  downloadFile: vi.fn(),
  getPreset: vi.fn(),
  buildRemoteBackupCommand: vi.fn(),
  buildRemoteCleanupCommand: vi.fn(),
  generateRemoteBackupPath: vi.fn(),
}));

vi.mock("@/lib/concurrency/advisory-lock", () => {
  const held = new Set<string>();
  return { acquireAdvisoryLock: vi.fn(async () => async () => {}), tryAcquireAdvisoryLock: async (namespace: string, id: string) => {
    const key = namespace + ":" + id;
    if (held.has(key)) return null;
    held.add(key);
    return async () => { held.delete(key); };
  } };
});

vi.mock("@/lib/storage/offsite/schema", () => ({
  validateOffsiteConfigForUse: () => [],
}));
vi.mock("@/lib/settings/offsite", () => ({ loadOffsiteConfig: offsiteMocks.loadConfig }));

vi.mock("@/lib/storage/offsite/s3-client", () => ({
  S3Client: class {
    constructor(clientConfig: Record<string, unknown>) {
      offsiteMocks.constructedWith.push(clientConfig);
    }
    deleteObject = offsiteMocks.deleteObject;
    headObject = offsiteMocks.headObject;
    putFile = offsiteMocks.putFile;
  },
}));

vi.mock("@/lib/auth/owner-session", () => ({
  loadJobOwnerSession: async () => ({ userId: "owner", roles: ["admin"], currentTeamId: null }),
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    $queryRaw: mocks.queryRaw,
    server: { count: async () => 1 },
    vpsBackupRecord: {
      findUnique: mocks.findUnique,
      updateMany: mocks.updateMany,
      update: mocks.update,
      create: mocks.create,
      findMany: mocks.findMany,
      delete: mocks.delete,
      deleteMany: mocks.deleteMany,
    },
  },
}));

vi.mock("@/lib/ssh/client", () => ({
  buildSshParamsFromServer: mocks.buildSshParamsFromServer,
  execRemoteCommand: mocks.execRemoteCommand,
}));

vi.mock("@/lib/ssh/sftp-service", () => ({
  downloadFile: mocks.downloadFile,
}));

vi.mock("../vps-backup-presets", async (importOriginal) => ({
  ...await importOriginal<typeof import("../vps-backup-presets")>(),
  getPreset: mocks.getPreset,
  buildRemoteBackupCommand: mocks.buildRemoteBackupCommand,
  buildRemoteCleanupCommand: mocks.buildRemoteCleanupCommand,
  generateRemoteBackupPath: mocks.generateRemoteBackupPath,
}));

const {
  runVpsBackupRecord,
  assertPortableVpsBackupPath,
  deleteVpsBackupRecord,
  retryPendingVpsOffsiteUploads,
  abandonStalePendingVpsBackupRecords,
} = await import("../vps-backup-service");

const storageRoot = join(tmpdir(), `vch-vps-backup-test-${process.pid}`);

function baseRecord() {
  return {
    id: "rec_1",
    createdBy: "owner",
    serverId: "srv_1",
    backupType: "nginx-config",
    status: "PENDING",
    server: {
      id: "srv_1",
      teamId: "team_1", agentTokenHash: null,
      host: "10.0.0.1",
      port: 22,
      username: "root",
      sshKeyId: null,
      password: "secret",
      sshKey: null,
      enabled: true,
    },
    schedule: null,
  };
}

describe("abandonStalePendingVpsBackupRecords", () => {
  it("reports exactly the rows returned by the atomic sweep", async () => {
    mocks.queryRaw.mockResolvedValueOnce([{ id: "rec_a" }, { id: "rec_b" }]);
    expect(await abandonStalePendingVpsBackupRecords()).toEqual({ abandoned: 2, ids: ["rec_a", "rec_b"] });
    mocks.queryRaw.mockResolvedValueOnce([]);
    expect(await abandonStalePendingVpsBackupRecords()).toEqual({ abandoned: 0, ids: [] });
  });
});

describe("runVpsBackupRecord false-success guards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VCH_STORAGE_ROOT = storageRoot;
    rmSync(storageRoot, { recursive: true, force: true });
    mkdirSync(storageRoot, { recursive: true });

    mocks.findUnique.mockResolvedValue(baseRecord());
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "rec_1",
      ...data,
    }));
    mocks.getPreset.mockReturnValue({ type: "nginx-config" });
    mocks.generateRemoteBackupPath.mockReturnValue("/tmp/vch-backup_test.tar.gz");
    mocks.buildRemoteBackupCommand.mockReturnValue("tar czf /tmp/vch-backup_test.tar.gz /etc/nginx");
    mocks.buildRemoteCleanupCommand.mockReturnValue("rm -f /tmp/vch-backup_test.tar.gz");
    mocks.buildSshParamsFromServer.mockResolvedValue({
      teamId: "team_1", agentTokenHash: null,
      host: "10.0.0.1",
      port: 22,
      username: "root",
      password: "secret",
    });
    // Default: remote cleanup / extra SSH legs succeed (failRecord best-effort uses .catch).
    mocks.execRemoteCommand.mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });
  });

  it("fails a backup of a Windows node up front instead of running POSIX shell there", async () => {
    // A schedule on a Windows node failed every run with a shell error.
    mocks.findUnique.mockResolvedValue({ ...baseRecord(), server: { ...baseRecord().server, operatingSystem: "WINDOWS" } });

    const result = await runVpsBackupRecord("rec_1");

    expect(result.success).toBe(false);
    expect(result.errorMessage).toMatch(/Linux/);
    expect(mocks.execRemoteCommand).not.toHaveBeenCalled();
  });

  it("fails when remote SSH exitCode is null (connection failure)", async () => {
    mocks.execRemoteCommand.mockResolvedValueOnce({
      stdout: "",
      stderr: "Connection timed out",
      exitCode: null,
    });

    const result = await runVpsBackupRecord("rec_1");

    expect(result.success).toBe(false);
    expect(result.errorMessage).toMatch(/SSH connection failed/i);
    expect(mocks.downloadFile).not.toHaveBeenCalled();
    expect(mocks.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "rec_1", status: { in: ["PENDING", "RUNNING"] } },
        data: expect.objectContaining({ status: "FAILED" }),
      }),
    );
  });

  it("fails when remote SSH exitCode is non-zero", async () => {
    mocks.execRemoteCommand.mockResolvedValueOnce({
      stdout: "",
      stderr: "tar: Permission denied",
      exitCode: 1,
    });

    const result = await runVpsBackupRecord("rec_1");

    expect(result.success).toBe(false);
    expect(result.errorMessage).toMatch(/exit 1/);
    expect(mocks.downloadFile).not.toHaveBeenCalled();
  });

  it("fails when SFTP download pipeline errors (does not mark COMPLETED)", async () => {
    mocks.execRemoteCommand
      .mockResolvedValueOnce({ stdout: "ok", stderr: "", exitCode: 0 })
      .mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });

    const badStream = new Readable({
      read() {
        this.destroy(new Error("SFTP stream aborted"));
      },
    });
    mocks.downloadFile.mockResolvedValueOnce({ stream: badStream, size: 0 });

    const result = await runVpsBackupRecord("rec_1");

    expect(result.success).toBe(false);
    expect(result.errorMessage).toMatch(/SFTP stream aborted|aborted/i);
    // Must not have written COMPLETED
    const completedCalls = mocks.update.mock.calls.filter(
      (call) => call[0]?.data?.status === "COMPLETED",
    );
    expect(completedCalls).toHaveLength(0);
  });

  it("removes the partial archive when the transfer stops half-way", async () => {
    // Only a finished transfer was cleaned up: 64 KiB of a cut-off download
    // stayed on disk under a FAILED record that does not point at it.
    const { readdirSync } = await import("node:fs");
    let sent = false;
    const cutOff = new Readable({
      read() {
        if (!sent) {
          sent = true;
          this.push(Buffer.alloc(65_536, 1));
          return;
        }
        this.destroy(new Error("connection reset mid-transfer"));
      },
    });
    mocks.downloadFile.mockResolvedValueOnce({ stream: cutOff, size: 131_072 });

    const result = await runVpsBackupRecord("rec_1");

    expect(result.success).toBe(false);
    const leftovers = readdirSync(storageRoot, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    expect(leftovers).toEqual([]);
  });

  it("fails when local archive is empty/too small even if remote command exited 0", async () => {
    mocks.execRemoteCommand
      .mockResolvedValueOnce({ stdout: "ok", stderr: "", exitCode: 0 })
      .mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });

    const tiny = Buffer.from("x"); // far below 32-byte guard
    mocks.downloadFile.mockResolvedValueOnce({
      stream: Readable.from([tiny]),
      size: tiny.length,
    });

    const result = await runVpsBackupRecord("rec_1");
    expect(result.success).toBe(false);
    expect(result.errorMessage).toMatch(/empty or too small/i);
    const completedCalls = mocks.update.mock.calls.filter(
      (call) => call[0]?.data?.status === "COMPLETED",
    );
    expect(completedCalls).toHaveLength(0);
  });

  it("rejects a short clean EOF and removes the incomplete artifact", async () => {
    mocks.downloadFile.mockResolvedValueOnce({ stream: Readable.from([Buffer.alloc(64)]), size: 128 });
    const result = await runVpsBackupRecord("rec_1");
    expect(result).toMatchObject({ success: false, errorMessage: expect.stringContaining("expected 128 bytes, received 64") });
    expect(existsSync(join(storageRoot, "storage/vps-backups/srv_1/nginx-config-rec_1.tar.gz"))).toBe(false);
    expect(mocks.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "COMPLETED" }) }));
  });

  it("S6-P1-4: rejects a size-matched Docker download without the verified remote digest", async () => {
    mocks.findUnique.mockResolvedValue({ ...baseRecord(), backupType: "docker-volumes" });
    mocks.downloadFile.mockResolvedValueOnce({ stream: Readable.from([Buffer.alloc(64)]), size: 64 });
    expect(await runVpsBackupRecord("rec_1")).toMatchObject({ success: false, errorMessage: expect.stringContaining("inventory") });
  });

  it("S6-P2-4: aborts the immediate S3 transfer on lease loss and retains the committed local archive", async () => {
    const controller = new AbortController();
    const localPath = "storage/vps-backups/srv_1/nginx-config-rec_1.tar.gz";
    mocks.findUnique.mockImplementation(async ({ select }) => select?.localPath ? {
      ...baseRecord(), status: "COMPLETED", localPath, offsiteKey: null, offsiteSize: null,
    } : baseRecord());
    const payload = Buffer.alloc(64, 7);
    mocks.downloadFile.mockResolvedValueOnce({ stream: Readable.from([payload]), size: 64 });
    offsiteMocks.loadConfig.mockResolvedValueOnce(ENABLE_OFFSITE_CONFIG);
    offsiteMocks.putFile.mockImplementationOnce(async (...args) => {
      expect(args.at(-1)).toBe(controller.signal);
      controller.abort(new Error("lease lost"));
      controller.signal.throwIfAborted();
    });
    await expect(runVpsBackupRecord("rec_1", { signal: controller.signal })).rejects.toThrow("lease lost");
    expect(readFileSync(join(storageRoot, localPath))).toEqual(payload);
  });

  it("releases the remote stream and preserves the existing archive if the local name is taken", async () => {
    const file = join(storageRoot, "storage/vps-backups/srv_1/nginx-config-rec_1.tar.gz");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "existing");
    const stream = Readable.from([Buffer.alloc(64)]);
    mocks.downloadFile.mockResolvedValueOnce({ stream, size: 64 });
    expect((await runVpsBackupRecord("rec_1")).success).toBe(false);
    expect(stream.destroyed).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("existing");
  });

  it("keeps the locally committed backup when its completion acknowledgement is lost", async () => {
    const localPath = "storage/vps-backups/srv_1/nginx-config-rec_1.tar.gz";
    const payload = Buffer.alloc(64, 7);
    mocks.downloadFile.mockResolvedValueOnce({ stream: Readable.from([payload]), size: payload.length });
    mocks.updateMany.mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(new Error("connection lost after commit"))
      .mockResolvedValueOnce({ count: 0 });
    mocks.findUnique.mockImplementation(async ({ select }) => select?.localPath ? {
      status: "COMPLETED", localPath, fileSize: "64", checksumSha256: "saved-checksum", remotePath: "/tmp/archive",
    } : baseRecord());
    expect(await runVpsBackupRecord("rec_1")).toMatchObject({ success: true, localPath, checksumSha256: "saved-checksum" });
    expect(readFileSync(join(storageRoot, localPath))).toEqual(payload);
  });

  it("uses a single server directory and a private SQL artifact for a database preset", async () => {
    const record = baseRecord();
    record.server.id = record.serverId = "legacy/customer";
    record.backupType = "postgres";
    mocks.findUnique.mockResolvedValue(record);
    mocks.execRemoteCommand.mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });
    mocks.downloadFile.mockResolvedValue({ stream: Readable.from([Buffer.alloc(64)]), size: 64 });
    const result = await runVpsBackupRecord(record.id);
    expect(result.success).toBe(true);
    expect(result.localPath).toMatch(/^storage\/vps-backups\/encoded-[a-f0-9]{64}\/postgres-rec_1\.sql\.gz$/);
    if (process.platform !== "win32") expect(statSync(join(storageRoot, result.localPath!)).mode & 0o777).toBe(0o600);
  });

  it("completes when remote backup + SFTP download succeed", async () => {
    const record = baseRecord();
    mocks.findUnique.mockResolvedValue({ ...record, server: { ...record.server, origin: "CUSTOMER" } });
    mocks.execRemoteCommand
      .mockResolvedValueOnce({ stdout: "ok", stderr: "", exitCode: 0 })
      .mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });

    // >= 32 bytes so the empty-archive guard does not fire
    const payload = Buffer.alloc(64, 0x1f);
    mocks.downloadFile.mockResolvedValueOnce({
      stream: Readable.from([payload]),
      size: payload.length,
    });

    const result = await runVpsBackupRecord("rec_1");

    expect(result.success).toBe(true);
    expect(mocks.findUnique).toHaveBeenCalledWith(expect.objectContaining({ include: expect.objectContaining({
      server: { select: expect.objectContaining({ origin: true }) },
    }) }));
    expect(mocks.buildSshParamsFromServer).toHaveBeenCalledWith(expect.objectContaining({ origin: "CUSTOMER" }), null, "team_1");
    expect(result.checksumSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.localPath).toMatch(/^storage\/vps-backups\/srv_1\//);
    // Completion is a status-guarded CAS (updateMany where status:RUNNING), never a
    // blind update-by-id — so a record the stale-RUNNING reaper already failed
    // cannot be resurrected back to COMPLETED by a late-finishing transfer.
    expect(mocks.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "rec_1", status: "RUNNING" },
        data: expect.objectContaining({ status: "COMPLETED", checksumSha256: result.checksumSha256 }),
      }),
    );
  });
});

describe("assertPortableVpsBackupPath", () => {
  it("rejects path traversal and absolute paths", () => {
    expect(() => assertPortableVpsBackupPath("../etc/passwd")).toThrow();
    expect(() => assertPortableVpsBackupPath("/tmp/x.tar.gz")).toThrow();
    expect(() => assertPortableVpsBackupPath("storage/other/x.tar.gz")).toThrow();
  });

  it("accepts expected layout", () => {
    expect(assertPortableVpsBackupPath("storage/vps-backups/srv/nginx-config-id.tar.gz")).toBe(
      "storage/vps-backups/srv/nginx-config-id.tar.gz",
    );
  });
});

describe("deleteVpsBackupRecord", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.deleteMany.mockResolvedValue({ count: 1 });
  });

  it("refuses to delete RUNNING records", async () => {
    mocks.findUnique.mockResolvedValueOnce({
      localPath: "storage/vps-backups/srv_1/nginx-config-rec_1.tar.gz",
      status: "RUNNING",
    });
    // Service translations default to zh; assert on the ConflictError, not copy.
    await expect(deleteVpsBackupRecord("rec_1")).rejects.toThrow(ConflictError);
    expect(mocks.delete).not.toHaveBeenCalled();
  });

  it("checks the recorded size and time of an unversioned copy and uses If-Match", async () => {
    const offsiteVersionId = null;
    const { offsiteDestination } = await import("@/lib/storage/offsite/destination");
    const record = {
      localPath: null, status: "COMPLETED", offsiteKey: "archive", offsiteDestination: offsiteDestination(ENABLE_OFFSITE_CONFIG),
      offsiteVersionId, offsiteSize: "42", offsiteUploadedAt: new Date("2026-01-01T00:00:01Z"),
    };
    const object = { size: 42, etag: "original", lastModified: "2026-01-01T00:00:00Z" };
    mocks.updateMany.mockResolvedValue({ count: 1 });
    for (const changed of [{ size: 43 }, { etag: "" }, { lastModified: "2026-01-02T00:00:00Z" }]) {
      mocks.findUnique.mockResolvedValueOnce(record);
      offsiteMocks.loadConfig.mockResolvedValueOnce(ENABLE_OFFSITE_CONFIG);
      offsiteMocks.headObject.mockResolvedValueOnce({ ...object, ...changed });
      await expect(deleteVpsBackupRecord("archive")).rejects.toThrow(ConflictError);
    }
    expect(offsiteMocks.deleteObject).not.toHaveBeenCalled();
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    mocks.findUnique.mockResolvedValueOnce({ ...record, status: "DELETING" });
    offsiteMocks.loadConfig.mockResolvedValueOnce(ENABLE_OFFSITE_CONFIG);
    offsiteMocks.headObject.mockResolvedValueOnce(object);
    await deleteVpsBackupRecord("archive");
    expect(offsiteMocks.headObject).toHaveBeenCalledWith("archive");
    expect(offsiteMocks.deleteObject).toHaveBeenCalledWith("archive", null, "original");
  });

  it("preserves the record after local cleanup fails and resumes after the remote deletion", async () => {
    const { offsiteDestination } = await import("@/lib/storage/offsite/destination");
    const localPath = "storage/vps-backups/srv_1/cleanup-fixture-" + process.pid + ".tar.gz";
    const absolute = resolvePath(config.storage.root || process.cwd(), localPath);
    // A directory has a real filesystem error on unlink, including when tests run as root.
    mkdirSync(absolute, { recursive: true });
    try {
      mocks.findUnique.mockResolvedValueOnce({ localPath, status: "COMPLETED", offsiteKey: "key", offsiteVersionId: "v1", offsiteDestination: offsiteDestination(ENABLE_OFFSITE_CONFIG) });
      offsiteMocks.loadConfig.mockResolvedValueOnce(ENABLE_OFFSITE_CONFIG);
      mocks.updateMany.mockResolvedValue({ count: 1 });
      await expect(deleteVpsBackupRecord("cleanup")).rejects.toThrow();
      expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ offsiteKey: null }) }));
      expect(mocks.deleteMany).not.toHaveBeenCalled();
      rmSync(absolute, { recursive: true });
      mocks.findUnique.mockResolvedValueOnce({ localPath, status: "DELETING", offsiteKey: null });
      await deleteVpsBackupRecord("cleanup");
      expect(offsiteMocks.deleteObject).toHaveBeenCalledWith("key", "v1");
      expect(offsiteMocks.deleteObject).toHaveBeenCalledTimes(1);
      expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { id: "cleanup", status: "DELETING", localPath: null, offsiteKey: null } });
    } finally { rmSync(absolute, { recursive: true, force: true }); }
  });

  it("deletes non-running records via deleteMany CAS", async () => {
    mocks.findUnique.mockResolvedValueOnce({
      localPath: null,
      status: "FAILED",
    });
    mocks.updateMany.mockResolvedValueOnce({ count: 1 });
    mocks.deleteMany.mockResolvedValueOnce({ count: 1 });
    await deleteVpsBackupRecord("rec_1");
    expect(mocks.deleteMany).toHaveBeenCalledWith({
      where: { id: "rec_1", status: "DELETING", localPath: null, offsiteKey: null },
    });
  });

  it("reports a conflict if a cleanup receipt changes before the final delete", async () => {
    mocks.findUnique.mockResolvedValueOnce({ status: "DELETING", offsiteKey: null, localPath: null });
    mocks.updateMany.mockResolvedValueOnce({ count: 1 });
    mocks.deleteMany.mockResolvedValueOnce({ count: 0 });
    await expect(deleteVpsBackupRecord("cleanup")).rejects.toThrow(ConflictError);
  });
});

describe("retryPendingVpsOffsiteUploads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("paginates beyond the oldest full batch", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: `vps-${String(index).padStart(3, "0")}`,
      createdAt: new Date(1_700_000_000_000 + index),
    }));
    mocks.findMany
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce([{ id: "vps-100", createdAt: new Date(1_700_000_000_100) }]);
    mocks.findUnique.mockResolvedValue({
      id: "pending",
      status: "PENDING",
      localPath: null,
      offsiteKey: null,
    });

    const result = await retryPendingVpsOffsiteUploads();

    expect(result).toEqual({ observed: 101, uploaded: 0, failed: 0, skipped: 101, errors: [] });
    // Keyset on (createdAt, id), not `cursor` + `skip: 1` (see pendingOffsiteAfter).
    const last = firstPage.at(-1)!;
    const secondCall = mocks.findMany.mock.calls[1]![0];
    expect(secondCall).not.toHaveProperty("cursor");
    expect(secondCall).not.toHaveProperty("skip");
    expect(secondCall.where.offsiteSize).toBeNull();
    expect(secondCall.where.OR).toEqual([
      { createdAt: { gt: last.createdAt } },
      { createdAt: last.createdAt, id: { gt: last.id } },
    ]);
  });
});

describe("uploadVpsBackupToOffsite", () => {
  it("streams with a 30-minute S3 budget instead of the 30s default", async () => {
    vi.clearAllMocks();
    offsiteMocks.constructedWith.length = 0;
    // Place the artifact under the same portable root the service resolves.
    const artifactRoot = resolvePath(config.storage.root || process.cwd());
    const localPath = "storage/vps-backups/srv_1/nginx-config-rec_to.tar.gz";
    const artifactPath = join(artifactRoot, localPath);
    mkdirSync(dirname(artifactPath), { recursive: true });
    writeFileSync(artifactPath, "artifact-bytes");
    try {
      mocks.findUnique.mockResolvedValueOnce({
        id: "rec_to",
        serverId: "srv_1",
        backupType: "nginx-config",
        status: "COMPLETED",
        localPath,
        checksumSha256: "a".repeat(64),
        offsiteKey: null,
      });
      offsiteMocks.loadConfig.mockResolvedValueOnce(ENABLE_OFFSITE_CONFIG);
      offsiteMocks.putFile.mockImplementationOnce(async () => {
        // The object is being published and its version has not yet reached the record.
        await expect(deleteVpsBackupRecord("rec_to")).rejects.toThrow(ConflictError);
        expect(mocks.deleteMany).not.toHaveBeenCalled();
        return { etag: "etag-1" };
      });
      offsiteMocks.headObject.mockResolvedValueOnce({ etag: "etag-1", lastModified: "Thu, 01 Jan 2026 00:00:05 GMT" });

      const { uploadVpsBackupToOffsite } = await import("../vps-backup-service");
      const result = await uploadVpsBackupToOffsite("rec_to");

      expect(result).toMatchObject({ ok: true, skipped: false, key: "vps-backups/srv_1/nginx-config-rec_to.tar.gz" });
      // Regression: the default 30s AbortSignal budget aborted large-artifact
      // uploads mid-stream. The client must be built with the 30-minute
      // streaming allowance (same as the control-plane offsite uploader).
      expect(offsiteMocks.constructedWith[0]).toMatchObject({
        endpoint: "https://s3.example.com",
        timeoutMs: 30 * 60 * 1000,
      });
      // The read-back of the uploaded object keeps the default budget and names the object in the receipt.
      expect(offsiteMocks.constructedWith).toHaveLength(2);
      expect(offsiteMocks.constructedWith[1]).not.toHaveProperty("timeoutMs");
      expect(offsiteMocks.headObject).toHaveBeenCalledWith("vps-backups/srv_1/nginx-config-rec_to.tar.gz");
      expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
        offsiteEtag: "etag-1", offsiteModifiedAt: new Date("2026-01-01T00:00:05.000Z"),
      }) }));
      expect(offsiteMocks.putFile).toHaveBeenCalledWith("vps-backups/srv_1/nginx-config-rec_to.tar.gz", artifactPath, "application/gzip", "a".repeat(64));
    } finally {
      rmSync(artifactPath, { force: true });
    }
  });
});
