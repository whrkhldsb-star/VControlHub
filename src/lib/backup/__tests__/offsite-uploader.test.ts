/**
 * Offsite-uploader unit tests.
 *
 * 覆盖 (best-effort pipeline):
 *   - offsite disabled → ok=true skipped=offsite_disabled
 *   - config invalid (缺字段) → ok=true skipped=config_invalid + issues 含字段名
 *   - backup record 不存在 → ok=false
 *   - backup record status != COMPLETED → ok=true skipped=backup_not_completed
 *   - happy path: mock S3Client + mock prisma → ok=true, key 含 backupId, etag 写回
 *   - 失败: S3 PUT 抛 S3Error → ok=false, errorMessage 写进 backup record (含服务商诊断)
 *
 * 用 vitest.mock 拦截 S3Client + prisma + getSetting + loadOffsiteConfig, 跟 M03 s3-client test
 * 一样的 fetchImpl 注入模式, 不去碰真 S3。
 */
import { decodeStructuredMessage } from "@/lib/i18n/structured-message";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/concurrency/advisory-lock", () => ({ tryAcquireAdvisoryLock: async () => async () => {} }));
vi.mock("@/lib/db", () => ({
  prisma: {
    setting: { upsert: vi.fn() },
    $transaction: (operations: Promise<unknown>[]) => Promise.all(operations),
    backupRecord: {
      findUnique: vi.fn(),
      update: vi.fn(),
      findMany: vi.fn(),
    },
  },
}));

vi.mock("@/lib/settings/service", () => ({
  getSetting: vi.fn(),
}));

const { sendEmailMock } = vi.hoisted(() => ({ sendEmailMock: vi.fn(async () => undefined) }));
vi.mock("@/lib/notification/email", () => ({ sendEmail: sendEmailMock }));

const { loadConfigMock, validateForUseMock } = vi.hoisted(() => {
  return {
    loadConfigMock: vi.fn<(...args: unknown[]) => unknown>(),
    validateForUseMock: vi.fn<(...args: unknown[]) => unknown>(),
  };
});

vi.mock("@/lib/offsite/schema", () => ({
  validateOffsiteConfigForUse: (validateForUseMock as unknown as (...args: unknown[]) => unknown),
}));
vi.mock("@/lib/settings/offsite", () => ({ loadOffsiteConfig: (loadConfigMock as unknown as (...args: unknown[]) => unknown) }));

const { putObjectMock, putFileMock, headObjectMock, deleteObjectMock, listObjectsMock, MockS3Client, S3ErrorClass } = vi.hoisted(() => {
  const putObjectMock = vi.fn();
  const putFileMock = vi.fn();
  const headObjectMock = vi.fn();
  const deleteObjectMock = vi.fn();
  const listObjectsMock = vi.fn();
  class MockS3Client {
    putObject = putObjectMock;
    putFile = putFileMock;
    headObject = headObjectMock;
    deleteObject = deleteObjectMock;
    listObjects = listObjectsMock;
    constructor(_config: unknown) {
      // ignore — test provides the mock fns at module scope
    }
  }
  class S3ErrorClass extends Error {
    constructor(msg: string, readonly status: number, readonly code: string) {
      super(msg);
      this.name = "S3Error";
    }
  }
  return { putObjectMock, putFileMock, headObjectMock, deleteObjectMock, listObjectsMock, MockS3Client, S3ErrorClass };
});

vi.mock("@/lib/offsite/s3-client", async (original) => ({
  ...await original<typeof import("@/lib/offsite/s3-client")>(),
  S3Client: MockS3Client,
  S3Error: S3ErrorClass,
}));

import { prisma } from "@/lib/db";
import { getSetting } from "@/lib/settings/service";

import { retryPendingOffsiteUploads, uploadBackupToOffsite } from "../offsite-uploader";

const mockPrisma = prisma as unknown as {
  setting: { upsert: ReturnType<typeof vi.fn> };
  backupRecord: {
    findUnique: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
  };
};
const mockGetSetting = getSetting as unknown as ReturnType<typeof vi.fn>;
const originalBackupDir = process.env.BACKUP_DIR;

const baseConfig = {
  enabled: true,
  provider: "minio" as const,
  endpoint: "https://minio.local",
  region: "us-east-1",
  bucket: "backups",
  accessKeyId: "AKIA",
  secretAccessKey: "secret",
  pathPrefix: "vcontrolhub-backups/",
  dailyWindowHour: 3,
  retentionDays: 30,
  failureAlertRecipient: "",
};

const baseRecord = {
  id: "rec-1",
  type: "DATABASE",
  status: "COMPLETED",
  filePath: "backups/2026-06-17/rec-1.sql",
  fileSize: "1024",
  note: null,
  errorMessage: null,
  createdBy: null,
  createdAt: new Date("2026-06-17T10:00:00Z"),
  updatedAt: new Date("2026-06-17T10:00:00Z"),
  completedAt: new Date("2026-06-17T10:00:00Z"),
  offsiteKey: null,
  offsiteUploadedAt: null,
  offsiteSize: null,
};

beforeEach(() => {
  delete process.env.BACKUP_DIR;
  loadConfigMock.mockReset();
  validateForUseMock.mockReset();
  validateForUseMock.mockReturnValue([]);
  putObjectMock.mockReset();
  putFileMock.mockReset();
  headObjectMock.mockReset();
  deleteObjectMock.mockReset();
  listObjectsMock.mockReset();
  mockGetSetting.mockReset();
  mockGetSetting.mockResolvedValue("true");
  mockPrisma.backupRecord.findUnique.mockReset();
  mockPrisma.backupRecord.findUnique.mockResolvedValue({ ...baseRecord });
  mockPrisma.backupRecord.update.mockReset();
  mockPrisma.backupRecord.update.mockResolvedValue({ ...baseRecord });
  mockPrisma.backupRecord.findMany.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
  if (originalBackupDir === undefined) delete process.env.BACKUP_DIR;
  else process.env.BACKUP_DIR = originalBackupDir;
});

describe("uploadBackupToOffsite", () => {
  it("offsite disabled → ok=true skipped=offsite_disabled", async () => {
    loadConfigMock.mockResolvedValue({ ...baseConfig, enabled: false });
    const result = await uploadBackupToOffsite({ backupId: "rec-1" });
    expect(result.ok).toBe(true);
    if (result.ok && result.skipped) {
      expect(result.reason).toBe("offsite_disabled");
    } else {
      expect.fail("expected skipped result");
    }
  });

  it("config invalid is persisted as a failed upload", async () => {
    loadConfigMock.mockResolvedValue(baseConfig);
    validateForUseMock.mockReturnValue(["endpoint 未配置"]);
    const result = await uploadBackupToOffsite({ backupId: "rec-1" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("ConfigInvalid");
      expect(result.error).toContain("endpoint 未配置");
    } else {
      expect.fail("expected failed result");
    }
    expect(mockPrisma.backupRecord.update).toHaveBeenCalledWith({
      where: { id: "rec-1" },
      data: { errorMessage: expect.stringContaining("ConfigInvalid") },
    });
  });

  it("backup record 不存在 → ok=false code=BackupNotFound", async () => {
    loadConfigMock.mockResolvedValue(baseConfig);
    mockPrisma.backupRecord.findUnique.mockResolvedValue(null);
    const result = await uploadBackupToOffsite({ backupId: "missing" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("BackupNotFound");
    }
  });

  it("backup record status 不是 COMPLETED → skipped=backup_not_completed", async () => {
    loadConfigMock.mockResolvedValue(baseConfig);
    mockPrisma.backupRecord.findUnique.mockResolvedValue({ ...baseRecord, status: "RUNNING" });
    const result = await uploadBackupToOffsite({ backupId: "rec-1" });
    expect(result.ok).toBe(true);
    if (result.ok && result.skipped) {
      expect(result.reason).toBe("backup_not_completed");
    } else {
      expect.fail("expected skipped result");
    }
  });

  it.each([undefined, "v1"])("records verification after a matching HEAD for version %s", async versionId => {
    loadConfigMock.mockResolvedValue(baseConfig);
    // 用真 backup 文件路径: 临时建一个 .sql 让 fs.readFile 成功
    const { mkdtemp, writeFile, rm, mkdir } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "offsite-upload-"));
    try {
      // resolveBackupPath(projectRoot, filePath) → join(projectRoot, "backups", filePath)
      // 所以 filePath 只能是 "test.sql", 文件放在 dir/backups/test.sql
      await mkdir(join(dir, "backups"));
      const relPath = "test.sql";
      const fullPath = join(dir, "backups", relPath);
      await writeFile(fullPath, "SELECT 1;\n".repeat(200));
      mockPrisma.backupRecord.findUnique.mockResolvedValue({
        ...baseRecord,
        filePath: relPath,
      });
      putObjectMock.mockResolvedValue({ etag: "etag-abc", versionId });
      headObjectMock.mockImplementation(async () => ({
        etag: "etag-abc", versionId, size: putObjectMock.mock.calls[0]![1].length, lastModified: "Thu, 01 Jan 2026 00:00:05 GMT",
      }));
      const result = await uploadBackupToOffsite({ backupId: "rec-1", projectRoot: dir });
      // The receipt names the object by what the store reported for it right after the upload.
      const receipt = JSON.parse(mockPrisma.setting.upsert.mock.calls[0]![0].create.value);
      expect(receipt.verifiedAt).toEqual(expect.any(String));
      if (versionId) expect(headObjectMock).toHaveBeenCalledWith(receipt.key, versionId);
      else expect(receipt).toMatchObject({ etag: "etag-abc", modifiedAt: "2026-01-01T00:00:05.000Z" });
      expect(result.ok).toBe(true);
      if (result.ok && !result.skipped) {
        expect(result.etag).toBe("etag-abc");
        expect(result.key).toContain("rec-1");
        expect(result.key).toMatch(/\.gz$/);
        expect(result.compressed).toBe(true);
        expect(result.compressedSize).toBeGreaterThan(0);
        expect(result.originalSize).toBeGreaterThan(result.compressedSize);
        expect(mockPrisma.backupRecord.update).toHaveBeenCalledTimes(1);
        const updateArg = mockPrisma.backupRecord.update.mock.calls[0]?.[0];
        expect(updateArg?.data?.offsiteKey).toContain("rec-1");
        expect(updateArg?.data?.offsiteSize).toBeDefined();
        expect(updateArg?.data?.errorMessage).toBeNull();
      } else {
        expect.fail("expected ok=true not skipped");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("lets a lost job lease cancel the upload in flight and records nothing", async () => {
    loadConfigMock.mockResolvedValue(baseConfig);
    mockPrisma.backupRecord.findUnique.mockResolvedValue({ ...baseRecord, filePath: "test.sql" });
    const lease = new AbortController();
    putObjectMock.mockImplementation(async (_key: string, _body: Buffer, _type: string, signal?: AbortSignal) => {
      expect(signal).toBe(lease.signal);
      lease.abort(new Error("job lease lost"));
      signal!.throwIfAborted();
    });
    const { mkdtemp, writeFile, rm, mkdir } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "offsite-upload-"));
    try {
      await mkdir(join(dir, "backups"));
      await writeFile(join(dir, "backups", "test.sql"), "SELECT 1;\n");
      await expect(uploadBackupToOffsite({ backupId: "rec-1", projectRoot: dir, signal: lease.signal })).rejects.toThrow("job lease lost");
      expect(mockPrisma.backupRecord.update).not.toHaveBeenCalled();
      expect(mockPrisma.setting.upsert).not.toHaveBeenCalled();
      expect(sendEmailMock).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("S3 PUT 抛 S3Error → ok=false code 透传, errorMessage 写回 record (含服务商诊断)", async () => {
    loadConfigMock.mockResolvedValue(baseConfig);
    mockPrisma.backupRecord.findUnique.mockResolvedValue({
      ...baseRecord,
      filePath: "test.sql",
    });
    const S3ErrorMock = (await import("@/lib/offsite/s3-client")).S3Error;
    putObjectMock.mockRejectedValue(new (S3ErrorMock as any)("bucket not found", 404, "NoSuchBucket"));
    const { mkdtemp, writeFile, rm, mkdir } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "offsite-upload-"));
    try {
      await mkdir(join(dir, "backups"));
      await writeFile(join(dir, "backups/test.sql"), "x".repeat(2000));
      const result = await uploadBackupToOffsite({ backupId: "rec-1", projectRoot: dir });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("NoSuchBucket");
        expect(result.error).toContain("bucket not found");
      }
      // prisma.update 应被调 1 次 (写错误进 errorMessage)
      expect(mockPrisma.backupRecord.update).toHaveBeenCalledTimes(1);
      const updateArg = mockPrisma.backupRecord.update.mock.calls[0]?.[0];
      expect(decodeStructuredMessage(updateArg.data.errorMessage)).toMatchObject({
        code: "backend.stored.offsiteFailure", params: { detail: expect.stringMatching(/^NoSuchBucket:/) },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("offsite.compress=false → 不压缩, ext 为空, contentType=octet-stream", async () => {
    loadConfigMock.mockResolvedValue(baseConfig);
    mockPrisma.backupRecord.findUnique.mockResolvedValue({
      ...baseRecord,
      filePath: "test.sql",
    });
    mockGetSetting.mockResolvedValue("false");
    putObjectMock.mockResolvedValue({ etag: "etag-raw" });
    const { mkdtemp, writeFile, rm, mkdir } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "offsite-upload-"));
    try {
      await mkdir(join(dir, "backups"));
      await writeFile(join(dir, "backups/test.sql"), "raw content");
      const result = await uploadBackupToOffsite({ backupId: "rec-1", projectRoot: dir });
      expect(result.ok).toBe(true);
      if (result.ok && !result.skipped) {
        expect(result.compressed).toBe(false);
        expect(result.key).not.toMatch(/\.gz$/);
        expect(result.originalSize).toBe(result.compressedSize);
        expect(result.ratio).toBe(1);
        const putCall = putObjectMock.mock.calls[0];
        expect(putCall?.[2]).toBe("application/octet-stream");
      } else {
        expect.fail("expected ok=true not skipped");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([12, 8 * 1024 * 1024])("rejects a changed original before uploading its gzip (%i bytes)", async (size) => {
    loadConfigMock.mockResolvedValue(baseConfig);
    mockPrisma.backupRecord.findUnique.mockResolvedValue({ ...baseRecord, filePath: "data.sql", checksumSha256: "0".repeat(64) });
    const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "offsite-digest-"));
    try {
      await mkdir(join(dir, "backups"));
      await writeFile(join(dir, "backups", "data.sql"), Buffer.alloc(size, 7));
      expect(await uploadBackupToOffsite({ backupId: "rec-1", projectRoot: dir })).toMatchObject({ ok: false, code: "ChecksumMismatch" });
      expect(putObjectMock).not.toHaveBeenCalled();
      expect(putFileMock).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("streams large pre-compressed backup artifacts instead of buffering them", async () => {
    loadConfigMock.mockResolvedValue(baseConfig);
    mockPrisma.backupRecord.findUnique.mockResolvedValue({
      ...baseRecord,
      filePath: "large.sql.gz",
      checksumSha256: "a".repeat(64),
    });
    putFileMock.mockResolvedValue({ etag: "etag-stream" });
    const { mkdtemp, writeFile, rm, mkdir } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "offsite-stream-"));
    try {
      await mkdir(join(dir, "backups"));
      await writeFile(join(dir, "backups/large.sql.gz"), Buffer.alloc(8 * 1024 * 1024, 7));
      const result = await uploadBackupToOffsite({ backupId: "rec-1", projectRoot: dir });
      expect(result.ok).toBe(true);
      expect(putFileMock).toHaveBeenCalledWith(
        expect.stringContaining("rec-1"),
        join(dir, "backups/large.sql.gz"),
        "application/octet-stream",
        "a".repeat(64),
      );
      expect(putObjectMock).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("removes the temporary gzip after streaming a large uncompressed artifact", async () => {
    loadConfigMock.mockResolvedValue(baseConfig);
    mockPrisma.backupRecord.findUnique.mockResolvedValue({
      ...baseRecord,
      filePath: "large.sql",
    });
    let streamedPath = "";
    putFileMock.mockImplementation(async (_key: string, filePath: string) => {
      streamedPath = filePath;
      return { etag: "etag-stream-gzip" };
    });
    const { access, mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "offsite-stream-"));
    try {
      await mkdir(join(dir, "backups"));
      await writeFile(join(dir, "backups/large.sql"), Buffer.alloc(8 * 1024 * 1024, 7));
      const result = await uploadBackupToOffsite({ backupId: "rec-1", projectRoot: dir });
      expect(result.ok).toBe(true);
      expect(streamedPath).toContain("vch-offsite-");
      await expect(access(streamedPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("retryPendingOffsiteUploads", () => {
  it("paginates past a full batch even when every old record is skipped", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: `rec-${String(index).padStart(3, "0")}`,
      createdAt: new Date(1_700_000_000_000 + index),
    }));
    mockPrisma.backupRecord.findMany
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce([{ id: "rec-100", createdAt: new Date(1_700_000_000_100) }]);
    mockPrisma.backupRecord.findUnique.mockImplementation(async ({ where }) => ({
      ...baseRecord,
      id: where.id,
      status: "RUNNING",
    }));

    const result = await retryPendingOffsiteUploads();

    expect(result).toEqual({ observed: 101, uploaded: 0, failed: 0, skipped: 101, errors: [] });
    // The next page is everything after the last row seen, by (createdAt, id).
    // Not `cursor` + `skip: 1`: an uploaded row leaves the filter, and the
    // skip then dropped the first row still waiting.
    const last = firstPage.at(-1)!;
    const secondCall = mockPrisma.backupRecord.findMany.mock.calls[1]![0];
    expect(secondCall).not.toHaveProperty("cursor");
    expect(secondCall).not.toHaveProperty("skip");
    expect(secondCall.where).toEqual({
      status: "COMPLETED",
      offsiteKey: null,
      offsiteSize: null,
      OR: [{ createdAt: { gt: last.createdAt } }, { createdAt: last.createdAt, id: { gt: last.id } }],
    });
  });

  it("does not email one alert per pending backup; it reports the failures for one summary", async () => {
    // A rotated key failed every pending backup and emailed each of them,
    // on each of the daily job's attempts.
    mockPrisma.backupRecord.findMany.mockResolvedValueOnce([{ id: "rec-a" }, { id: "rec-b" }, { id: "rec-c" }]);
    mockPrisma.backupRecord.findUnique.mockImplementation(async ({ where }) => ({ ...baseRecord, id: where.id }));
    loadConfigMock.mockResolvedValue({ ...baseConfig, failureAlertRecipient: "ops@example.com" });
    validateForUseMock.mockReturnValue(["secretAccessKey 未配置"]);
    sendEmailMock.mockClear();

    const result = await retryPendingOffsiteUploads();

    expect(result.failed).toBe(3);
    expect(result.errors).toHaveLength(3);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("still alerts for a single backup's own upload", async () => {
    loadConfigMock.mockResolvedValue({ ...baseConfig, failureAlertRecipient: "ops@example.com" });
    validateForUseMock.mockReturnValue(["secretAccessKey 未配置"]);
    sendEmailMock.mockClear();
    await uploadBackupToOffsite({ backupId: "rec-1" });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });
});

