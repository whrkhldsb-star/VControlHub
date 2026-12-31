import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  createRecord: vi.fn(async () => ({ id: "new-record" })),
  enqueue: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: async () => ({ session: { userId: "admin", roles: ["admin"], currentTeamId: null } }),
}));
vi.mock("@/lib/server/team-access", () => ({ assertServerTeamAccess: async () => ({ ok: true }) }));
vi.mock("@/lib/ssh/lifecycle-lock", () => ({ withServerInUse: (_id: string, work: () => Promise<unknown>) => work() }));
vi.mock("@/lib/db", () => ({
  prisma: {
    $transaction: mocks.transaction,
    server: { findUnique: async () => ({ id: "srv", enabled: true, name: "server", teamId: "team" }) },
  },
}));
vi.mock("@/lib/backup/vps-backup-service", () => ({
  createVpsBackupRecord: mocks.createRecord,
  VPS_BACKUP_CREATE_JOB_TYPE: "vps-backup.create",
}));
vi.mock("@/lib/backup/vps-backup-schedule-service", () => ({}));
vi.mock("@/lib/job/service", () => ({ enqueueJob: mocks.enqueue }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.audit }));

import { POST as trigger } from "../[id]/vps-backup/records/route";
import { POST as retry } from "../[id]/vps-backup/records/[recordId]/retry/route";

describe("VPS backup dispatch", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([["manual", trigger], ["retry", retry]] as const)("%s aborts record creation when enqueue fails", async (_, post) => {
    const tx = {
      $queryRaw: vi.fn(), job: { findFirst: async () => null },
      vpsBackupRecord: { findFirst: async () => ({ id: "failed", status: "FAILED", backupType: "mysql" }) },
    };
    const failed = new Error("queue unavailable");
    mocks.transaction.mockImplementationOnce((work: (client: typeof tx) => Promise<unknown>) => work(tx));
    mocks.enqueue.mockRejectedValueOnce(failed);

    const request = new Request("http://local/api/servers/srv/vps-backup/records", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ backupType: "mysql" }),
    });
    const response = await post(request, { params: Promise.resolve({ id: "srv", recordId: "failed" }) });

    expect(response.status).toBe(500);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.createRecord).toHaveBeenCalledWith(expect.objectContaining({ serverId: "srv" }), tx);
    expect(mocks.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      payload: { recordId: "new-record", serverId: "srv", teamId: "team", ...(post === retry && { retryOf: "failed" }) },
    }), tx);
    await expect(mocks.transaction.mock.results[0]!.value).rejects.toBe(failed);
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});

describe("deployment rollback", () => {
  it("checks the source command and run status on both the latest and historical runs", () => {
    const deploymentsPage = readFileSync("src/app/deployments/page.tsx", "utf8");
    expect(deploymentsPage).toContain("canRollbackSourceCommand(latestRun.commandRequest, latestRun.status)");
    expect(deploymentsPage).toContain("canRollbackSourceCommand(r.commandRequest, r.status)");
  });
});
