import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recoverStaleRunningJobs } from "@/lib/job/service-maintenance";
import { staleJobHandlers } from "../job-recovery";

const db = vi.hoisted(() => ({
  job: { updateManyAndReturn: vi.fn(), update: vi.fn(), findMany: vi.fn(), fields: { maxAttempts: "maxAttempts" } },
  jobEvent: { create: vi.fn(), createMany: vi.fn() },
  vpsBackupRecord: { findUnique: vi.fn(), updateMany: vi.fn() },
  $transaction: vi.fn(async (work: (client: unknown) => unknown) => work(db)),
}));
vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/downloads/reconcile", () => ({ failRelayTask: vi.fn() }));
vi.mock("@/lib/playbook/service", () => ({ reconcileTerminalPlaybookJobs: vi.fn() }));

const job = { id: "job", type: "vps-backup.create", teamId: "team", targetServerId: "server", payload: { recordId: "record" } };
const result = { fileSize: "4096", checksumSha256: "hash", localPath: "storage/vps-backups/server/files-record.tar.gz" };
const saved = { ...result, serverId: "server", jobId: job.id, createdAt: new Date(0), completedAt: new Date(100) };

describe("exhausted VPS create jobs", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.job.updateManyAndReturn.mockResolvedValueOnce([]).mockResolvedValueOnce([job]);
    db.jobEvent.createMany.mockResolvedValue({ count: 1 });
  });

  it("commits exactly one completion journal entry without running failure cleanup", async () => {
    db.vpsBackupRecord.findUnique.mockResolvedValue(saved);
    const afterCommit = vi.fn();
    const recovered = await recoverStaleRunningJobs({ staleBefore: new Date(), handlers: { ...staleJobHandlers, afterCommit } });
    expect(db.vpsBackupRecord.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "record", status: "COMPLETED", server: { teamId: "team" }, serverId: "server", OR: [{ jobId: "job" }, { jobId: null }] },
    }));
    expect(recovered).toEqual({ count: 1, recovered: [], failed: [], completed: ["job"] });
    expect(db.job.update).toHaveBeenCalledWith({
      where: { id: "job" },
      data: { status: "COMPLETED", completedAt: saved.completedAt, progress: "100%", errorMessage: null, result },
    });
    expect(db.jobEvent.create).toHaveBeenCalledWith({ data: expect.objectContaining({ jobId: "job", type: "completed", payload: result }) });
    expect(db.jobEvent.createMany).not.toHaveBeenCalled();
    expect(afterCommit).not.toHaveBeenCalled();
  });

  it("keeps an exhausted failure when the matching archive did not commit", async () => {
    db.vpsBackupRecord.findUnique.mockResolvedValue(null);
    expect(await recoverStaleRunningJobs({ staleBefore: new Date(), handlers: staleJobHandlers }))
      .toMatchObject({ count: 1, failed: ["job"], completed: [] });
    expect(db.job.update).not.toHaveBeenCalled();
    expect(db.jobEvent.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ jobId: "job", type: "failed" })] });
  });

  it("adopts only an unambiguous matching job for an older unlinked archive", async () => {
    db.vpsBackupRecord.findUnique.mockResolvedValue({ ...saved, jobId: null });
    db.job.findMany.mockResolvedValueOnce([{ id: "job" }, { id: "another" }]).mockResolvedValueOnce([{ id: "job" }]);
    db.vpsBackupRecord.updateMany.mockResolvedValue({ count: 1 });
    const recover = () => staleJobHandlers.onExhausted(job, db as unknown as Prisma.TransactionClient);
    expect(await recover()).toBeUndefined();
    expect(db.vpsBackupRecord.updateMany).not.toHaveBeenCalled();
    expect(await recover()).toEqual({ result, completedAt: saved.completedAt });
    expect(db.vpsBackupRecord.updateMany).toHaveBeenCalledWith({
      where: { id: "record", status: "COMPLETED", jobId: null }, data: { jobId: "job" },
    });
  });
});
