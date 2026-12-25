import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pruneOldVpsBackupRecords, resumeVpsBackupRemovals } from "../vps-backup-retention";

const io = vi.hoisted(() => ({
  findMany: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(),
  updateMany: vi.fn(), deleteMany: vi.fn(), unlink: vi.fn(), release: vi.fn(), warn: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: { vpsBackupRecord: io } }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({ tryAcquireAdvisoryLock: async () => io.release }));
vi.mock("@/lib/logging", () => ({ createLogger: () => ({ warn: io.warn }) }));
vi.mock("../vps-backup-artifacts", () => ({ removeLocalArchive: io.unlink }));

const id = "old";
const localPath = "storage/vps-backups/server/old.gz";
const localDeleteRequestedAt = new Date(1000);

describe("local VPS retention", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    io.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "new" }]).mockResolvedValueOnce([{ id }]);
    io.findFirst.mockResolvedValue({ localPath, backupType: "files", completedAt: new Date(0), offsiteKey: null, offsiteDestination: null });
    io.findUnique.mockResolvedValue({ localPath, localDeleteRequestedAt });
    io.updateMany.mockResolvedValue({ count: 1 });
    io.deleteMany.mockResolvedValue({ count: 1 });
  });

  it("waits for a committed intent before unlink, guarding the newest backup in the same schedule", async () => {
    const claim = Promise.withResolvers<{ count: number }>();
    io.updateMany.mockReturnValueOnce(claim.promise);
    const pruning = pruneOldVpsBackupRecords("server", 1, { scheduleId: "schedule" });
    await vi.waitFor(() => expect(io.updateMany).toHaveBeenCalledOnce());
    expect(io.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id, status: "COMPLETED", scheduleId: "schedule",
        server: { vpsBackupRecords: { some: expect.objectContaining({ backupType: "files", scheduleId: "schedule" }) } },
      }),
      data: { status: "PRUNING", localDeleteRequestedAt: expect.any(Date) },
    });
    expect(io.unlink).not.toHaveBeenCalled();
    claim.resolve({ count: 1 });
    expect(await pruning).toBe(1);
    expect(io.unlink).toHaveBeenCalledWith(localPath);
    expect(io.deleteMany).toHaveBeenCalledAfter(io.unlink);
    expect(io.release).toHaveBeenCalledAfter(io.deleteMany);
  });

  it("leaves the file alone if the claim loses its compare-and-set", async () => {
    io.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await pruneOldVpsBackupRecords("server", 1)).toBe(0);
    expect(io.unlink).not.toHaveBeenCalled();
    expect(io.deleteMany).not.toHaveBeenCalled();
    expect(io.release).toHaveBeenCalledOnce();
  });

  it("retains a failed unlink for the next sweep and never deletes a surviving offsite receipt", async () => {
    io.unlink.mockImplementationOnce(() => { throw new Error("denied"); });
    expect(await pruneOldVpsBackupRecords("server", 1)).toBe(0);
    expect(io.deleteMany).not.toHaveBeenCalled();
    expect(io.warn).toHaveBeenCalledOnce();
    expect(io.updateMany).toHaveBeenLastCalledWith({
      where: expect.objectContaining({ id, status: "PRUNING" }), data: { errorMessage: encodeStructuredMessage({ code: "backend.stored.localPruneFailed", params: { message: "denied" } }) },
    });
    io.findMany.mockResolvedValueOnce([{ id }]);
    io.deleteMany.mockResolvedValueOnce({ count: 0 });
    expect(await resumeVpsBackupRemovals()).toBe(1);
    expect(io.deleteMany).toHaveBeenCalledWith({ where: { id, status: "PRUNING", localPath, localDeleteRequestedAt, offsiteKey: null } });
    expect(io.updateMany).toHaveBeenLastCalledWith({
      where: { id, status: "PRUNING", localPath, localDeleteRequestedAt, offsiteKey: { not: null } },
      data: { status: "COMPLETED", localPath: null, localDeleteRequestedAt: null, errorMessage: null },
    });
  });
});
