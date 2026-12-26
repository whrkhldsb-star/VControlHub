/** @vitest-environment node */
import { describe, expect, it, vi } from "vitest";
import { listBackupRecords } from "../service-crud";
import { summarizeBackupPolicy } from "../service-policy";
import { listVpsBackupRecords } from "../vps-backup-service";

const db = vi.hoisted(() => ({
  backupRecord: { findMany: vi.fn(), count: vi.fn() },
  vpsBackupRecord: { findMany: vi.fn() },
  $queryRaw: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  prisma: { ...db, $transaction: (work: (tx: typeof db) => Promise<unknown>) => work(db) },
}));

describe("backup byte counts", () => {
  it("preserves stored strings and converts native sizes before returning platform history", async () => {
    const timestamp = new Date("2026-01-01");
    const completed = { status: "COMPLETED", createdAt: timestamp };
    db.backupRecord.findMany.mockResolvedValueOnce([
      { ...completed, id: "one", type: "FULL", typeV2: "FULL", jobId: "internal", fileSize: BigInt("9007199254740993"), offsiteSize: BigInt(123) },
      { ...completed, id: "two", type: "FILES", typeV2: null, jobId: null, fileSize: "2", offsiteSize: null },
    ]);
    db.backupRecord.count.mockResolvedValueOnce(2);
    const group = { status: "COMPLETED", count: 1, older: 1, eligible: 1, oldest: timestamp, latest: timestamp, path: null };
    db.$queryRaw.mockResolvedValueOnce([
      { ...group, type: "FULL", bytes: "9007199254740993", largest: "9007199254740993", eligibleBytes: "9007199254740993" },
      { ...group, type: "FILES", bytes: "2", largest: "2", eligibleBytes: "2" },
    ]).mockResolvedValueOnce([]);

    const records = await listBackupRecords();
    expect(records[0]).toEqual({ ...completed, id: "one", type: "FULL", fileSize: "9007199254740993", offsiteSize: 123 });
    expect(records[1]).toEqual({ ...completed, id: "two", type: "FILES", fileSize: "2", offsiteSize: null });
    const expected = {
      totalCompletedSizeBytes: "9007199254740995",
      largestCompleted: { type: "FULL", sizeBytes: "9007199254740993" },
      byType: { FULL: { sizeBytes: "9007199254740993" }, FILES: { sizeBytes: 2 } },
    };
    expect(records.policySummary).toMatchObject({ ...expected, eligibleSizeBytes: "9007199254740995" });
    expect(summarizeBackupPolicy([...records])).toMatchObject(expected);
    expect(() => JSON.stringify({ records, summary: records.policySummary })).not.toThrow();
  });

  it("keeps the last safe integer numeric and sums beyond it exactly", () => {
    const completed = { type: "DATABASE", status: "COMPLETED", createdAt: new Date() };
    const summary = summarizeBackupPolicy([
      { ...completed, id: "a", fileSize: BigInt(Number.MAX_SAFE_INTEGER) },
      { ...completed, id: "b", fileSize: BigInt(2) },
    ]);
    expect(summary.largestCompleted?.sizeBytes).toBe(Number.MAX_SAFE_INTEGER);
    expect(summary.byType.DATABASE.sizeBytes).toBe("9007199254740993");
    expect(summary.totalCompletedSizeBytes).toBe("9007199254740993");
  });

  it("keeps the server and live customer scope when selecting a VPS record by id", async () => {
    db.vpsBackupRecord.findMany.mockResolvedValueOnce([]);
    await listVpsBackupRecords("server", { userId: "admin", roles: ["admin"], currentTeamId: "customer" }, 1, 0, "specific");
    expect(db.vpsBackupRecord.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { id: "specific", serverId: "server", server: { teamId: "customer", team: { deletedAt: null } } },
      skip: 0,
      take: 1,
    }));
  });

  it("returns JSON-ready VPS sizes without adding unselected fields", async () => {
    db.vpsBackupRecord.findMany.mockResolvedValueOnce([
      { id: "a", fileSize: BigInt(0) },
      { id: "b", fileSize: BigInt("9007199254740993") },
    ]);
    expect(await listVpsBackupRecords("server", { userId: "admin", roles: ["admin"], currentTeamId: null })).toStrictEqual([
      { id: "a", fileSize: 0 },
      { id: "b", fileSize: "9007199254740993" },
    ]);
  });
});
