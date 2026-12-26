import { beforeEach, describe, expect, it, vi } from "vitest";
import { recoverStaleRunningJobs } from "@/lib/job/service-maintenance";
import { staleJobHandlers } from "../job-recovery";

const db = vi.hoisted(() => ({
  job: { updateManyAndReturn: vi.fn(), update: vi.fn(), findMany: vi.fn(), fields: { maxAttempts: "maxAttempts" } },
  jobEvent: { create: vi.fn(), createMany: vi.fn() },
  backupRecord: { findUnique: vi.fn() },
  vpsBackupRecord: { findUnique: vi.fn() },
  $transaction: vi.fn(async (work: (client: unknown) => unknown) => work(db)),
}));
vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/downloads/reconcile", () => ({ failRelayTask: vi.fn() }));
vi.mock("@/lib/playbook/service", () => ({ reconcileTerminalPlaybookJobs: vi.fn() }));

const completedAt = new Date(100);
const vps = { fileSize: "4096", checksumSha256: "hash", localPath: "storage/vps-backups/server/files-record.tar.gz" };
const platform = { status: "COMPLETED", filePath: "backups/full.tar.gz", fileSize: "9007199254740993" };

describe.each([
  {
    type: "vps-backup.create", teamId: "team", targetServerId: "server", payload: { recordId: "record" },
    table: db.vpsBackupRecord, scope: { server: { teamId: "team" }, serverId: "server" },
    saved: vps, result: vps,
  },
  {
    type: "backup.create", teamId: null, targetServerId: null, payload: { backupId: "record" },
    table: db.backupRecord, scope: { teamId: null },
    saved: { ...platform, id: "record" }, result: { ...platform, backupId: "record" },
  },
])("exhausted $type jobs", ({ type, teamId, targetServerId, payload, table, scope, saved, result }) => {
  beforeEach(() => {
    vi.resetAllMocks();
    const job = { id: "job", type, teamId, targetServerId, payload };
    db.job.updateManyAndReturn.mockResolvedValueOnce([]).mockResolvedValueOnce([job]);
    db.jobEvent.createMany.mockResolvedValue({ count: 1 });
  });

  it("commits exactly one completion journal entry without running failure cleanup", async () => {
    table.findUnique.mockResolvedValue({ ...saved, completedAt });
    const afterCommit = vi.fn();
    const recovered = await recoverStaleRunningJobs({ staleBefore: new Date(), handlers: { ...staleJobHandlers, afterCommit } });
    expect(table.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "record", status: "COMPLETED", jobId: "job", ...scope },
    }));
    expect(recovered).toEqual({ count: 1, recovered: [], failed: [], completed: ["job"] });
    expect(db.job.update).toHaveBeenCalledWith({
      where: { id: "job" },
      data: { status: "COMPLETED", completedAt, progress: "100%", errorMessage: null, result },
    });
    expect(db.jobEvent.create).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining({ jobId: "job", type: "completed", payload: result }) });
    expect(db.jobEvent.createMany).not.toHaveBeenCalled();
    expect(afterCommit).not.toHaveBeenCalled();
  });

  it("keeps an exhausted failure when the matching archive did not commit", async () => {
    table.findUnique.mockResolvedValue(null);
    expect(await recoverStaleRunningJobs({ staleBefore: new Date(), handlers: staleJobHandlers }))
      .toMatchObject({ count: 1, failed: ["job"], completed: [] });
    expect(db.job.update).not.toHaveBeenCalled();
    expect(db.jobEvent.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ jobId: "job", type: "failed" })] });
  });
});
