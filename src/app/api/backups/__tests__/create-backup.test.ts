import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireApiPermission: vi.fn(),
  createBackupRecord: vi.fn(),
  enqueueJob: vi.fn(),
  backupRecordUpdateMany: vi.fn(),
  tx: {} as Record<string, unknown>,
  transaction: vi.fn(),
  audit: vi.fn(),
  publish: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: { $transaction: mocks.transaction } }));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: mocks.publish }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.audit }));

vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: mocks.requireApiPermission,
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

const { POST } = await import("../route");

function submit(data: FormData) {
  return POST(new Request("http://local/api/backups", {
    method: "POST", headers: { cookie: "vps-locale=zh" }, body: JSON.stringify(Object.fromEntries(data)),
  }));
}

describe("POST /api/backups", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.backupRecordUpdateMany.mockResolvedValue({ count: 1 });
    mocks.tx.backupRecord = { updateMany: mocks.backupRecordUpdateMany, findFirst: vi.fn(async () => null) };
    mocks.tx.$executeRaw = vi.fn();
    mocks.transaction.mockImplementation(callback => callback(mocks.tx));
    mocks.requireApiPermission.mockResolvedValue({ session: { userId: "u1", currentTeamId: "team_a", roles: ["admin"] } });
    mocks.createBackupRecord.mockResolvedValue({ id: "bak1", type: "FULL", status: "PENDING", teamId: null, jobId: null, updatedAt: new Date("2026-01-01T00:00:00Z") });
    mocks.enqueueJob.mockResolvedValue({ id: "job1" });
  });

  it("queues backup creation as a durable background job instead of running it in the request", async () => {
    const formData = new FormData();
    formData.set("type", "FULL");
    formData.set("note", "  upgrade canary  ");

    const response = await submit(formData);
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ taskId: "job:job1" });

    expect(mocks.createBackupRecord).toHaveBeenCalledWith({ type: "FULL", createdBy: "u1", note: "upgrade canary", teamId: null }, mocks.tx);
    expect(mocks.enqueueJob).toHaveBeenCalledWith({
      type: "backup.create",
      title: "创建完整备份",
      payload: { backupId: "bak1", teamId: null },
      createdBy: "u1",
      maxAttempts: 1,
      teamId: null,
    }, mocks.tx);
    expect(mocks.requireApiPermission).toHaveBeenCalledWith("backup:create");
    expect(mocks.publish).toHaveBeenCalledTimes(2);
    expect(mocks.audit).toHaveBeenCalledWith("u1", "backup.create", { backupId: "bak1", jobId: "job1", async: true }, undefined, null);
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
    expect((await submit(form)).status).toBe(500);
    expect(rolledBack).toHaveBeenCalledWith(failed);
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("rejects invalid backup types before creating records", async () => {
    const formData = new FormData();
    formData.set("type", "SNAPSHOT");

    const response = await submit(formData);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("备份类型无效") });

    expect(mocks.createBackupRecord).not.toHaveBeenCalled();
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });
});
