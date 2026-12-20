import path from "node:path";

import { describe, expect, it, vi, beforeEach } from "vitest";

const {
  mockPrisma,
  rmMock,
  statMock,
} = vi.hoisted(() => ({
  mockPrisma: {
    job: { count: vi.fn() },
    backupRecord: {
      findMany: vi.fn(),
      deleteMany: vi.fn(),
      updateMany: vi.fn(),

    },
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
  },
  rmMock: vi.fn(),
  statMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  getLockKeys: () => ({ k1: 1, k2: 2 }),
  tryAcquireAdvisoryLock: vi.fn(async () => vi.fn(async () => undefined)),
  acquireAdvisoryLock: vi.fn(async () => vi.fn(async () => undefined)),
  lockForTransaction: vi.fn(async () => undefined),
}));
vi.mock("node:fs/promises", () => ({
  default: { rm: rmMock, stat: statMock },
  rm: rmMock,
  stat: statMock,
}));

const { previewPlatformRetention, pruneOldBackupRecords, pruneOldBackupRecordsNow } = await import("../service");

const baseRecord = (overrides: Record<string, unknown>) => ({
  id: "bak_default",
  type: "DATABASE",
  status: "COMPLETED",
  filePath: "backups/db.sql.gz",
  fileSize: "1024",
  createdAt: new Date("2026-05-01T00:00:00Z"),
  updatedAt: new Date("2026-05-01T00:00:00Z"),
  completedAt: new Date("2026-05-01T00:00:00Z"),
  ...overrides,
});

describe("pruneOldBackupRecords — pure planner", () => {
  it("never returns records inside the keep-latest window that are also within the cutoff", () => {
    const now = new Date("2026-06-15T00:00:00Z");
    const recent = baseRecord({ id: "bak_recent_1", completedAt: new Date("2026-06-10T00:00:00Z") });
    const plan = pruneOldBackupRecords([recent], { olderThanDays: 30, keepLatestPerType: 3, now });
    expect(plan.candidates).toEqual([]);
  });

  it("marks records beyond the keep window but past the cutoff as exceeds-keep-latest", () => {
    const now = new Date("2026-06-15T00:00:00Z");
    const records = [
      baseRecord({ id: "bak_keep_1", completedAt: new Date("2026-06-10T00:00:00Z") }),
      baseRecord({ id: "bak_keep_2", completedAt: new Date("2026-06-08T00:00:00Z") }),
      baseRecord({ id: "bak_keep_3", completedAt: new Date("2026-06-05T00:00:00Z") }),
      baseRecord({ id: "bak_old_1", completedAt: new Date("2026-04-01T00:00:00Z") }),
      baseRecord({ id: "bak_old_2", completedAt: new Date("2026-03-01T00:00:00Z") }),
    ];
    const plan = pruneOldBackupRecords(records, { olderThanDays: 30, keepLatestPerType: 3, now });
    // FIFO: oldest first.
    expect(plan.candidates.map((c) => c.id)).toEqual(["bak_old_2", "bak_old_1"]);
    expect(plan.candidates.every((c) => c.reason === "exceeds-keep-latest")).toBe(true);
  });

  it("preserves the keep-latest window even when every retained record is old", () => {
    const now = new Date("2026-06-15T00:00:00Z");
    const records = [
      baseRecord({ id: "bak_oldest", completedAt: new Date("2025-01-01T00:00:00Z") }),
      baseRecord({ id: "bak_middle", completedAt: new Date("2025-02-01T00:00:00Z") }),
      baseRecord({ id: "bak_newest", completedAt: new Date("2025-03-01T00:00:00Z") }),
    ];
    const plan = pruneOldBackupRecords(records, { olderThanDays: 30, keepLatestPerType: 3, now });
    expect(plan.candidates).toEqual([]);
  });

  it("skips non-COMPLETED records and unknown backup types", () => {
    const now = new Date("2026-06-15T00:00:00Z");
    const records = [
      baseRecord({ id: "bak_failed", status: "FAILED", completedAt: new Date("2025-01-01T00:00:00Z") }),
      baseRecord({ id: "bak_running", status: "RUNNING", completedAt: undefined, createdAt: new Date("2025-01-01T00:00:00Z") }),
      baseRecord({ id: "bak_unknown_type", type: "FOO", completedAt: new Date("2025-01-01T00:00:00Z") }),
    ];
    const plan = pruneOldBackupRecords(records, { olderThanDays: 30, keepLatestPerType: 3, now });
    expect(plan.candidates).toEqual([]);
  });

  it("applies keepLatestPerType per type, not globally", () => {
    const now = new Date("2026-06-15T00:00:00Z");
    const records = [
      // 3 newest DATABASE, 1 stale DATABASE
      baseRecord({ id: "db_new_1", type: "DATABASE", completedAt: new Date("2026-06-10T00:00:00Z") }),
      baseRecord({ id: "db_new_2", type: "DATABASE", completedAt: new Date("2026-06-08T00:00:00Z") }),
      baseRecord({ id: "db_new_3", type: "DATABASE", completedAt: new Date("2026-06-05T00:00:00Z") }),
      baseRecord({ id: "db_old", type: "DATABASE", completedAt: new Date("2026-04-01T00:00:00Z") }),
      // 2 FILES (within keep window for FILES)
      baseRecord({ id: "files_new_1", type: "FILES", filePath: "backups/files-1.tar.gz", completedAt: new Date("2026-06-10T00:00:00Z") }),
      baseRecord({ id: "files_new_2", type: "FILES", filePath: "backups/files-2.tar.gz", completedAt: new Date("2026-06-09T00:00:00Z") }),
    ];
    const plan = pruneOldBackupRecords(records, { olderThanDays: 30, keepLatestPerType: 3, now });
    expect(plan.candidates.map((c) => c.id)).toEqual(["db_old"]);
    expect(plan.oldestKeptByType.DATABASE).toEqual(new Date("2026-06-05T00:00:00Z"));
    expect(plan.oldestKeptByType.FILES).toBeNull();
  });

  it("uses default olderThanDays=30 and keepLatestPerType=3 when no options provided", () => {
    const now = new Date("2026-06-15T00:00:00Z");
    const plan = pruneOldBackupRecords([], { now });
    expect(plan.olderThanDays).toBe(30);
    expect(plan.keepLatestPerType).toBe(3);
    expect(plan.cutoff).toEqual(new Date("2026-05-16T00:00:00Z"));
  });
});

describe("pruneOldBackupRecordsNow — runtime orchestrator", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.$transaction.mockImplementation((callback) => callback(mockPrisma));
    mockPrisma.backupRecord.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.backupRecord.deleteMany.mockResolvedValue({ count: 1 });
    mockPrisma.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) => sql.join("").includes("pg_try_advisory") ? [{ held: true }] : [{ used: false }]);
    mockPrisma.job.count.mockResolvedValue(0);
    rmMock.mockReset();
    process.env.BACKUP_DIR = "/var/backups/vcontrolhub";
  });

  it("previews the worker's expired failures and voids even when the newest completed copies are protected", async () => {
    const records = ["COMPLETED", "FAILED", "VOIDED"].map(status =>
      baseRecord({ id: status, status, filePath: `backups/${status}.sql.gz`, createdAt: new Date(0), completedAt: new Date(0) }));
    mockPrisma.backupRecord.findMany.mockResolvedValue(records);
    const policy = { olderThanDays: 15, keepLatestPerType: 4 };
    expect(await previewPlatformRetention(policy)).toEqual({
      counts: { COMPLETED: 0, FAILED: 1, VOIDED: 1, PRUNING: 0 }, total: 2, bytes: 2048,
    });
    expect(mockPrisma.backupRecord.deleteMany).not.toHaveBeenCalled();
    const result = await pruneOldBackupRecordsNow({ ...policy, platformScope: true });
    expect(result.candidateIds).toEqual(["FAILED", "VOIDED"]);
    expect((await previewPlatformRetention({ ...policy, keepLatestPerType: 0 })).counts.COMPLETED).toBe(1);
  });

  it("skips pruning entirely when teamId is missing (fail closed)", async () => {
    const result = await pruneOldBackupRecordsNow({ projectRoot: "/opt/app" });
    expect(result.deletedRecords).toBe(0);
    expect(result.fileErrors.some((e) => e.includes("teamId"))).toBe(true);
    expect(mockPrisma.backupRecord.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.backupRecord.deleteMany).not.toHaveBeenCalled();
  });

  it("prunes a schedule's own backups even when the schedule has no customer", async () => {
    // A platform schedule made in the all-customers view carries no teamId:
    // its retention was refused on every run and its backups piled up.
    mockPrisma.backupRecord.findMany.mockResolvedValueOnce([
      baseRecord({ id: "bak_sched_old", completedAt: new Date("2026-04-01T00:00:00Z") }),
    ]);
    rmMock.mockResolvedValueOnce(undefined);
    const result = await pruneOldBackupRecordsNow({ projectRoot: "/opt/app", scheduleId: "sch_1", keepLatestPerType: 0 });
    expect(result.deletedRecords).toBe(1);
    const where = mockPrisma.backupRecord.findMany.mock.calls[0]?.[0]?.where;
    expect(where).toMatchObject({ scheduleId: "sch_1" });
    expect(where).not.toHaveProperty("teamId");
  });

  it("prunes the platform's own backups, and only those, when the caller acts for the platform", async () => {
    // "Clean up now" in the all-customers view was refused for lack of a customer while the job reported success.
    mockPrisma.backupRecord.findMany.mockResolvedValueOnce([
      baseRecord({ id: "bak_platform_old", completedAt: new Date("2026-04-01T00:00:00Z") }),
    ]);
    rmMock.mockResolvedValueOnce(undefined);
    const result = await pruneOldBackupRecordsNow({ projectRoot: "/opt/app", platformScope: true, keepLatestPerType: 0 });
    expect(result.deletedRecords).toBe(1);
    // Backups no customer owns: never a customer's.
    expect(mockPrisma.backupRecord.findMany.mock.calls[0]?.[0]?.where).toMatchObject({ teamId: null });
  });

  it("still refuses manual backups (no schedule) without a customer", async () => {
    const result = await pruneOldBackupRecordsNow({ projectRoot: "/opt/app", scheduleId: null });
    expect(result.deletedRecords).toBe(0);
    expect(mockPrisma.backupRecord.findMany).not.toHaveBeenCalled();
  });

  it("returns zero counts when no records match retention", async () => {
    mockPrisma.backupRecord.findMany.mockResolvedValueOnce([
      baseRecord({ id: "bak_recent", completedAt: new Date() }),
    ]);
    const result = await pruneOldBackupRecordsNow({ projectRoot: "/opt/app", teamId: "team_1", keepLatestPerType: 0 });
    expect(result.deletedRecords).toBe(0);
    expect(result.filesDeleted).toBe(0);
    expect(result.candidateIds).toEqual([]);
    expect(mockPrisma.backupRecord.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ teamId: "team_1" }),
      }),
    );
    expect(mockPrisma.backupRecord.findMany.mock.calls[0]?.[0]).not.toHaveProperty("take");
    expect(mockPrisma.backupRecord.deleteMany).not.toHaveBeenCalled();
    expect(rmMock).not.toHaveBeenCalled();
  });

  it("loses the cleanup claim to a retry without unlinking its archive", async () => {
    const record = baseRecord({ id: "retrying", status: "FAILED" });
    mockPrisma.backupRecord.findMany.mockResolvedValueOnce([record]);
    mockPrisma.backupRecord.updateMany.mockResolvedValueOnce({ count: 0 });
    const result = await pruneOldBackupRecordsNow({ teamId: "team", keepLatestPerType: 0 });
    expect(mockPrisma.backupRecord.updateMany).toHaveBeenCalledWith({
      where: { id: record.id, status: "FAILED", updatedAt: record.updatedAt }, data: { status: "PRUNING" },
    });
    expect(result.deletedRecords).toBe(0);
    expect(mockPrisma.backupRecord.deleteMany).not.toHaveBeenCalled();
    expect(rmMock).not.toHaveBeenCalled();
  });

  it("keeps an archive referenced by another record even outside the pruned customer", async () => {
    mockPrisma.backupRecord.findMany.mockResolvedValueOnce([baseRecord({ id: "duplicate", status: "PRUNING" })]);
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ held: true }]).mockResolvedValueOnce([{ used: true }]);
    const result = await pruneOldBackupRecordsNow({ teamId: "team", keepLatestPerType: 0 });
    expect(mockPrisma.$queryRaw.mock.calls[1]).toContain("backups/db.sql.gz");
    expect(result).toMatchObject({ deletedRecords: 1, filesDeleted: 0, filesSkipped: 1 });
    expect(rmMock).not.toHaveBeenCalled();
  });

  it.each(["arbitration", "last reference check"])("losing the retention lease during %s prevents unlink", async phase => {
    const lease = new AbortController();
    mockPrisma.backupRecord.findMany.mockResolvedValueOnce([baseRecord({})]);
    if (phase === "arbitration") mockPrisma.job.count.mockImplementationOnce(async () => { lease.abort(new Error("lease lost")); return 0; });
    else mockPrisma.$queryRaw.mockResolvedValueOnce([{ held: true }]).mockImplementationOnce(async () => { lease.abort(new Error("lease lost")); return [{ used: false }]; });
    await expect(pruneOldBackupRecordsNow({ teamId: "team", keepLatestPerType: 0, signal: lease.signal })).rejects.toThrow("lease lost");
    if (phase === "arbitration") expect(mockPrisma.backupRecord.updateMany).not.toHaveBeenCalled();
    expect(rmMock).not.toHaveBeenCalled();
  });

  it("deletes both DB row and file for matching candidates", async () => {
    mockPrisma.backupRecord.findMany.mockResolvedValueOnce([
      baseRecord({ id: "bak_old", completedAt: new Date("2026-04-01T00:00:00Z") }),
    ]);
    rmMock.mockResolvedValueOnce(undefined);

    const result = await pruneOldBackupRecordsNow({ projectRoot: "/opt/app", teamId: "team_1", keepLatestPerType: 0 });

    expect(result.deletedRecords).toBe(1);
    expect(result.filesDeleted).toBe(1);
    expect(result.candidateIds).toEqual(["bak_old"]);
    expect(rmMock).toHaveBeenCalledWith(path.join("/var/backups/vcontrolhub", "backups/db.sql.gz"));
    expect(mockPrisma.backupRecord.deleteMany).toHaveBeenCalledWith({ where: { id: "bak_old", status: "PRUNING" } });
  });

  it("skips missing files but still deletes the DB row (no orphan DB rows)", async () => {
    mockPrisma.backupRecord.findMany.mockResolvedValueOnce([
      baseRecord({ id: "bak_missing_file", completedAt: new Date("2026-04-01T00:00:00Z") }),
    ]);
    const enoent = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    rmMock.mockRejectedValueOnce(enoent);

    const result = await pruneOldBackupRecordsNow({ projectRoot: "/opt/app", teamId: "team_1", keepLatestPerType: 0 });

    expect(result.deletedRecords).toBe(1);
    expect(result.filesDeleted).toBe(0);
    expect(result.filesSkipped).toBe(1);
    expect(result.fileErrors).toEqual([]);
    expect(mockPrisma.backupRecord.deleteMany).toHaveBeenCalledWith({ where: { id: "bak_missing_file", status: "PRUNING" } });
  });

  it("keeps the DB record when the artifact path is invalid", async () => {
    mockPrisma.backupRecord.findMany.mockResolvedValueOnce([
      baseRecord({ id: "bak_traversal", filePath: "../etc/passwd", completedAt: new Date("2026-04-01T00:00:00Z") }),
    ]);

    const result = await pruneOldBackupRecordsNow({ projectRoot: "/opt/app", teamId: "team_1", keepLatestPerType: 0 });

    expect(result.deletedRecords).toBe(0);
    expect(result.filesDeleted).toBe(0);
    expect(result.fileErrors).toHaveLength(1);
    expect(result.fileErrors[0]).toContain("bak_traversal");
    expect(result.fileErrors[0]).toContain("可移植的相对路径");
  });

  it("keeps the DB record when artifact deletion fails so cleanup can be retried", async () => {
    mockPrisma.backupRecord.findMany.mockResolvedValueOnce([
      baseRecord({ id: "bak_eacces", completedAt: new Date("2026-04-01T00:00:00Z") }),
    ]);
    rmMock.mockRejectedValueOnce(Object.assign(new Error("permission denied"), { code: "EACCES" }));

    const result = await pruneOldBackupRecordsNow({ projectRoot: "/opt/app", teamId: "team_1", keepLatestPerType: 0 });

    expect(result.deletedRecords).toBe(0);
    expect(result.filesDeleted).toBe(0);
    expect(result.fileErrors[0]).toContain("bak_eacces");
  });

  it("processes candidates oldest-first (FIFO) for predictable cleanup order", async () => {
    mockPrisma.backupRecord.findMany.mockResolvedValueOnce([
      baseRecord({ id: "bak_b", completedAt: new Date("2026-04-15T00:00:00Z") }),
      baseRecord({ id: "bak_a", completedAt: new Date("2026-04-01T00:00:00Z") }),
      baseRecord({ id: "bak_c", completedAt: new Date("2026-04-20T00:00:00Z") }),
    ]);
    rmMock.mockResolvedValue(undefined);

    const result = await pruneOldBackupRecordsNow({ projectRoot: "/opt/app", teamId: "team_1", keepLatestPerType: 0 });
    expect(result.candidateIds).toEqual(["bak_a", "bak_b", "bak_c"]);
  });
});
