import { revalidatePath } from "next/cache";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  sessionHasPermission: vi.fn(),
  createBackupRecord: vi.fn(),
  enqueueJob: vi.fn(),
  revalidatePath: vi.fn(),
  backupRecordUpdateMany: vi.fn(),
  tx: {} as Record<string, unknown>,
  transaction: vi.fn(),
  audit: vi.fn(),
  publish: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: { $transaction: mocks.transaction } }));
vi.mock("@/lib/ws/operation-task-events", () => ({ publishOperationTasksUpdated: mocks.publish }));
vi.mock("@/lib/audit/service", () => ({ auditUserAction: mocks.audit }));

vi.mock("next/cache", () => ({
  revalidatePath: mocks.revalidatePath,
}));
vi.mock("@/lib/auth/require-session", () => ({
  requireSession: mocks.requireSession,
}));
vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: mocks.sessionHasPermission,
}));
vi.mock("@/lib/backup/service", () => ({
  createBackupRecord: mocks.createBackupRecord,
}));
vi.mock("@/lib/backup/job-worker", () => ({
  BACKUP_CREATE_JOB_TYPE: "backup.create",
}));
vi.mock("@/lib/job/service", () => ({
  enqueueJob: mocks.enqueueJob,
}));

const { createBackupAction } = await import("../actions");

describe("createBackupAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.backupRecordUpdateMany.mockResolvedValue({ count: 1 });
    mocks.tx.backupRecord = { updateMany: mocks.backupRecordUpdateMany };
    mocks.transaction.mockImplementation(callback => callback(mocks.tx));
    mocks.requireSession.mockResolvedValue({ userId: "u1", currentTeamId: "team_a", roles: ["admin"], permissions: ["backup:create"] });
    mocks.sessionHasPermission.mockReturnValue(true);
    mocks.createBackupRecord.mockResolvedValue({ id: "bak1", type: "FULL", status: "PENDING", teamId: null, jobId: null, updatedAt: new Date("2026-01-01T00:00:00Z") });
    mocks.enqueueJob.mockResolvedValue({ id: "job1" });
  });

  it("queues backup creation as a durable background job instead of running it in the request", async () => {
    const formData = new FormData();
    formData.set("type", "FULL");
    formData.set("note", "  upgrade canary  ");

    await expect(createBackupAction({ success: false }, formData)).resolves.toEqual({ success: true, taskId: "job:job1" });

    expect(mocks.createBackupRecord).toHaveBeenCalledWith({ type: "FULL", createdBy: "u1", note: "upgrade canary", teamId: null }, mocks.tx);
    expect(mocks.enqueueJob).toHaveBeenCalledWith({
      type: "backup.create",
      title: "创建完整备份",
      payload: { backupId: "bak1", teamId: null },
      createdBy: "u1",
      maxAttempts: 1,
      teamId: null,
    }, mocks.tx);
    expect(revalidatePath).toHaveBeenCalledWith("/backups");
  });

  it("propagates an enqueue failure out of the transaction before announcing the backup", async () => {
    const failed = new Error("queue unavailable");
    const rolledBack = vi.fn();
    mocks.transaction.mockImplementationOnce(async callback => {
      try { return await callback(mocks.tx); }
      catch (error) { rolledBack(error); throw error; }
    });
    mocks.enqueueJob.mockRejectedValueOnce(failed);
    const form = new FormData();
    form.set("type", "FULL");
    expect(await createBackupAction({ success: false }, form)).toEqual({ success: false, error: failed.message });
    expect(rolledBack).toHaveBeenCalledWith(failed);
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("rejects invalid backup types before creating records", async () => {
    const formData = new FormData();
    formData.set("type", "SNAPSHOT");

    await expect(createBackupAction({ success: false }, formData)).resolves.toEqual({ success: false, error: "备份类型无效" });

    expect(mocks.createBackupRecord).not.toHaveBeenCalled();
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });
});
