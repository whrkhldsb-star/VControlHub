import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireApiPermission: vi.fn(), getBackupRecord: vi.fn(), jobFindFirst: vi.fn(), enqueueJob: vi.fn(), auditUserAction: vi.fn() }));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: mocks.requireApiPermission }));
vi.mock("@/lib/backup/service", () => ({ getBackupRecord: mocks.getBackupRecord }));
vi.mock("@/lib/db", () => ({ prisma: { $transaction(work: (tx: unknown) => unknown) { return work(this); }, $executeRaw: vi.fn(), job: { findFirst: mocks.jobFindFirst } } }));
vi.mock("@/lib/job/service", () => ({ enqueueJob: mocks.enqueueJob }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction }));
vi.mock("@/lib/backup/job-worker", () => ({ BACKUP_DRILL_JOB_TYPE: "backup.drill" }));

const route = await import("../route");
const session = { userId: "u1", roles: ["admin"], currentTeamId: "team-1" };

describe("backup drill route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiPermission.mockResolvedValue({ session });
    mocks.jobFindFirst.mockResolvedValue(null);
    mocks.enqueueJob.mockResolvedValue({ id: "j1" });
    mocks.auditUserAction.mockResolvedValue(undefined);
  });

  // An administrator viewing a customer can also drill a platform-owned archive.
  it.each([
    { scope: "customer", teamId: "team-1" },
    { scope: "platform", teamId: null },
  ])("looks up the backup in the current view and keeps its $scope scope on the job and audit", async ({ teamId }) => {
    mocks.getBackupRecord.mockResolvedValue({ id: "b1", type: "DATABASE", status: "COMPLETED", teamId });
    const response = await route.POST(new Request("http://local/api/backups/b1/drill", { method: "POST" }), { params: Promise.resolve({ id: "b1" }) });
    expect(response.status).toBe(202);
    expect(mocks.getBackupRecord).toHaveBeenCalledWith("b1", session, expect.anything());
    expect(mocks.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
      type: "backup.drill", createdBy: "u1", teamId, payload: { backupId: "b1", teamId },
    }), mocks.getBackupRecord.mock.calls[0]![2]);
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u1", "backup.drill", { backupId: "b1", jobId: "j1", destructive: false }, undefined, teamId);
  });
});
