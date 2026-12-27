/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";

const { mockPrisma, mockStorageCaps } = vi.hoisted(() => ({
  mockPrisma: {
    $queryRaw: vi.fn(),
    storageNode: { findMany: vi.fn() },
    server: { findMany: vi.fn() },
    executionLog: { findMany: vi.fn() },
    job: { findMany: vi.fn(), groupBy: vi.fn() },
    commandRequest: { findMany: vi.fn(), groupBy: vi.fn() },
    commandTarget: { findMany: vi.fn() },
    scheduledTask: { findMany: vi.fn() },
    downloadTask: { findMany: vi.fn(), groupBy: vi.fn() },
    syncJob: { findMany: vi.fn(), groupBy: vi.fn() },
    backupRecord: { findMany: vi.fn(), groupBy: vi.fn() },
    deploymentRun: { findMany: vi.fn(), count: vi.fn() },
  },
  mockStorageCaps: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/settings/runtime", () => ({
  getOperationTaskListLimit: vi.fn(async () => 100),
}));
vi.mock("@/lib/storage/access-control", () => ({
  assertStorageAccess: vi.fn(async () => ({ allowed: true })),
  getStorageAccessCapabilityKey: vi.fn(
    ({ storageNodeId, relativePath }: { storageNodeId: string; relativePath: string }) =>
      `${storageNodeId}:${relativePath}`,
  ),
  getStorageAccessCapabilities: mockStorageCaps,
}));
vi.mock("@/lib/sync/service-crud", () => ({
  syncVisibility: vi.fn(() => ({})),
  visibleSyncPaths: vi.fn(async () => (row: { sourcePath: string }) => !row.sourcePath.includes("secret")),
  filterSyncHistory: vi.fn((rows: unknown[]) => rows),
}));

const { listOperationTaskResult } = await import("../service");
const { evaluateDownloadTargetsReadable } = await import("@/lib/downloads");

const ADMIN_SESSION = {
  userId: "admin-1",
  roles: ["admin" as const],
  currentTeamId: "team-1",
  permissions: [
    "task:read" as const,
    "command:read" as const,
    "command:approve" as const,
    "server:read" as const,
    "storage:read" as const,
    "backup:read" as const,
    "deploy:read" as const,
    "team:manage" as const,
  ],
};

describe("operation task unfiltered counts & unconditional logPreview masking (R20 Item 4 & 6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.job.findMany.mockResolvedValue([]);
    mockPrisma.commandRequest.findMany.mockResolvedValue([]);
    mockPrisma.downloadTask.findMany.mockResolvedValue([]);
    mockPrisma.syncJob.findMany.mockResolvedValue([]);
    mockPrisma.backupRecord.findMany.mockResolvedValue([]);
    mockPrisma.deploymentRun.findMany.mockResolvedValue([]);
    mockPrisma.commandTarget.findMany.mockResolvedValue([]);
    mockPrisma.$queryRaw.mockResolvedValue([]);
  });

  it("deduplicates readable-path checks across batches and keeps denials in their original positions", async () => {
    const storageNode = { id: "node-1", basePath: "/drive" };
    const targets = Array.from({ length: 4_001 }, (_, i) => ({ storageNode, targetPath: `/drive/path-${i}` }));
    mockStorageCaps
      .mockResolvedValueOnce(new Map([["node-1:path-0", { canRead: true }], ["node-1:path-1", { canRead: false }]]))
      .mockResolvedValueOnce(new Map([["node-1:path-4000", { canRead: true }]]));

    const readable = await evaluateDownloadTargetsReadable([
      ...targets,
      targets[0]!,
      { storageNode, targetPath: "/drive/../private" },
      { storageNode: null, targetPath: "/drive/path-0" },
      { storageNode, targetPath: null },
    ], ADMIN_SESSION);

    expect(mockStorageCaps).toHaveBeenCalledTimes(2);
    expect(mockStorageCaps.mock.calls[0]![0].targets).toHaveLength(4_000);
    expect(mockStorageCaps).toHaveBeenLastCalledWith({
      session: expect.objectContaining(ADMIN_SESSION),
      targets: [{ storageNodeId: "node-1", relativePath: "path-4000" }],
    });
    expect(readable).toHaveLength(4_005);
    expect(readable.flatMap((allowed, index) => allowed ? [index] : [])).toEqual([0, 4_000, 4_001]);
  });

  it("computes stable unfiltered facet counts across all 6 sources even when filtered by status=failed", async () => {
    // 5 completed alert.evaluate jobs fold into 1 in `all`, plus 1 running + 1 failed job -> all=3, running=1, failed=1
    mockPrisma.job.groupBy.mockResolvedValueOnce([
      { status: "COMPLETED", type: "alert.evaluate", _count: { _all: 5 } },
      { status: "RUNNING", type: "backup.create", _count: { _all: 1 } },
      { status: "FAILED", type: "playbook.run", _count: { _all: 1 } },
    ]);
    // Commands: 2 PENDING_APPROVAL + 1 RUNNING + 1 FAILED + 2 REJECTED -> all=6, running=1, awaitingApproval=2, failed=1, rejected=2
    mockPrisma.commandRequest.groupBy.mockResolvedValueOnce([
      { status: "PENDING_APPROVAL", _count: { _all: 2 } },
      { status: "RUNNING", _count: { _all: 1 } },
      { status: "FAILED", _count: { _all: 1 } },
      { status: "REJECTED", _count: { _all: 2 } },
    ]);
    // Backups: 1 COMPLETED + 1 FAILED -> all=2, failed=1
    mockPrisma.backupRecord.groupBy.mockResolvedValueOnce([
      { status: "COMPLETED", _count: { _all: 1 } },
      { status: "FAILED", _count: { _all: 1 } },
    ]);
    // Deployments: total=4, running=1, failed=1, awaitingApproval=1, rejected=1
    mockPrisma.deploymentRun.count
      .mockResolvedValueOnce(4)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(1);
    // Downloads: 2 readable RUNNING + 4 denied FAILED -> only readable 2 count!
    mockPrisma.downloadTask.groupBy.mockResolvedValueOnce([
      {
        serverId: "srv-1",
        agentStorageNodeId: null,
        directStorageNodeId: "node-1",
        targetPath: "/drive/public",
        status: "RUNNING",
        _count: { _all: 2 },
      },
      {
        serverId: "srv-1",
        agentStorageNodeId: null,
        directStorageNodeId: "node-1",
        targetPath: "/drive/private",
        status: "FAILED",
        _count: { _all: 4 },
      },
    ]);
    mockPrisma.server.findMany.mockResolvedValueOnce([
      {
        id: "srv-1",
        storageNode: { id: "node-1", basePath: "/drive" },
        agentFileShares: [],
      },
    ]);
    mockStorageCaps.mockResolvedValueOnce(
      new Map([
        ["node-1:public", { canRead: true }],
        ["node-1:private", { canRead: false }],
      ]),
    );
    // Sync jobs: 1 visible ERROR (failed) + 1 visible IDLE (all only) + 3 hidden secret ERROR -> all=2, failed=1
    mockPrisma.syncJob.groupBy.mockResolvedValueOnce([
      { sourceServerId: "s1", targetServerId: "s2", sourcePath: "/data", targetPath: "/dst", status: "ERROR", _count: { _all: 1 } },
      { sourceServerId: "s1", targetServerId: "s2", sourcePath: "/data2", targetPath: "/dst2", status: "IDLE", _count: { _all: 1 } },
      { sourceServerId: "s1", targetServerId: "s2", sourcePath: "/secret", targetPath: "/dst3", status: "ERROR", _count: { _all: 3 } },
    ]);

    const result = await listOperationTaskResult({ status: "failed", q: "only-match-nothing" }, ADMIN_SESSION);

    expect(result.tasks).toEqual([]);
    expect(result.counts).toEqual({
      all: 3 + 6 + 2 + 4 + 2 + 2, // 19
      running: 1 + 1 + 0 + 1 + 2 + 0, // 5
      awaitingApproval: 0 + 2 + 0 + 1 + 0 + 0, // 3
      // A rejected request never ran: it is counted on its own, not as a failure.
      failed: 1 + 1 + 1 + 1 + 0 + 1, // 5
      rejected: 0 + 2 + 0 + 1 + 0 + 0, // 3
    });
  });

  it("groups a failed job by the refusal code even when progress still names the last stage", async () => {
    mockPrisma.job.findMany.mockResolvedValueOnce([{
      id: "sync", type: "storage.sync", title: "Sync", status: "FAILED",
      createdAt: new Date(), updatedAt: new Date(),
      progress: encodeStructuredMessage({ code: "backend.stored.scanAll" }),
      errorMessage: encodeStructuredMessage({ code: "backend.execution.storageRevoked" }),
    }]);
    mockPrisma.job.groupBy.mockResolvedValueOnce([{ type: "storage.sync", status: "FAILED", _count: { _all: 1 } }]);
    const result = await listOperationTaskResult({}, {
      userId: "reader", currentTeamId: "team-1", roles: [], permissions: ["task:read"],
    });
    expect(result.failureSummary.map(item => item.reason)).toEqual(["权限或认证失败"]);
  });

  it("decodes structured job text before applying the 180-character preview limit", async () => {
    const node = "a".repeat(200);
    mockPrisma.job.findMany.mockResolvedValueOnce([{
      id: "scan", type: "storage.scan", title: "Scan", status: "RUNNING",
      createdAt: new Date(), updatedAt: new Date(),
      progress: encodeStructuredMessage({ code: "backend.stored.progress.scanNode", params: { node } }),
    }]);
    mockPrisma.job.groupBy.mockResolvedValueOnce([{ type: "storage.scan", status: "RUNNING", _count: { _all: 1 } }]);
    const result = await listOperationTaskResult({}, {
      userId: "reader", currentTeamId: "team-1", roles: [], permissions: ["task:read"],
    });
    const progress = `正在扫描 ${node}`;
    expect(result.tasks[0]).toMatchObject({ progress, logPreview: [`${progress.slice(0, 177)}...`] });
  });

  it("projects the same readable business statuses into the journal rows, filters and counts", async () => {
    const now = new Date();
    const job = { type: "download.execute", title: "Dispatch", createdAt: now, updatedAt: now,
      status: "COMPLETED", progress: "100%", _count: { events: 3 } };
    const download = { server: { storageNode: { id: "store", basePath: "/drive" } }, updatedAt: now };
    mockPrisma.job.findMany.mockResolvedValue([
      { ...job, id: "active", downloadTask: { ...download, targetPath: "/drive/public", status: "RUNNING", progress: "45%" } },
      { ...job, id: "failed", downloadTask: { ...download, targetPath: "/drive/public", status: "FAILED", progress: "failed" } },
      { ...job, id: "private", downloadTask: { ...download, targetPath: "/drive/private", status: "FAILED", progress: "secret" } },
      { ...job, id: "void", type: "backup.create", status: "FAILED", backupRecord: { status: "VOIDED", updatedAt: now } },
    ]);
    mockPrisma.job.groupBy.mockResolvedValue([]);
    mockPrisma.commandRequest.groupBy.mockResolvedValue([]);
    mockPrisma.backupRecord.groupBy.mockResolvedValue([]);
    mockPrisma.deploymentRun.count.mockResolvedValue(0);
    mockPrisma.downloadTask.groupBy.mockResolvedValue([]);
    mockPrisma.syncJob.groupBy.mockResolvedValue([]);
    mockStorageCaps.mockResolvedValue(new Map([["store:public", { canRead: true }], ["store:private", { canRead: false }]]));

    const result = await listOperationTaskResult({}, ADMIN_SESSION);
    expect(result.tasks).toMatchObject([
      { id: "job:active", status: "running", eventCount: 3, progress: "45%" },
      { id: "job:failed", status: "failed", eventCount: 3 },
      { id: "job:private", status: "completed", progress: "100%" },
      { id: "job:void", status: "cancelled", eventCount: 3 },
    ]);
    expect(result.counts).toEqual({ all: 4, running: 1, failed: 1, awaitingApproval: 0, rejected: 0 });
    const filtered = await listOperationTaskResult({ status: "failed" }, ADMIN_SESSION);
    expect(filtered.tasks.map(row => row.id)).toEqual(["job:failed"]);
    expect(filtered.counts).toEqual(result.counts);
  });

  it("masks secrets in command logPreview even when raw target output contains unmasked credentials", async () => {
    mockPrisma.job.groupBy.mockResolvedValue([]);
    mockPrisma.commandRequest.groupBy.mockResolvedValue([]);
    mockPrisma.backupRecord.groupBy.mockResolvedValue([]);
    mockPrisma.deploymentRun.count.mockResolvedValue(0);
    mockPrisma.downloadTask.groupBy.mockResolvedValue([]);
    mockPrisma.syncJob.groupBy.mockResolvedValue([]);
    mockPrisma.commandRequest.findMany.mockResolvedValueOnce([
      {
        id: "cmd-secret",
        title: "Deploy env",
        status: "FAILED",
        createdAt: new Date("2026-11-28T00:00:00Z"),
        updatedAt: new Date("2026-11-28T00:00:00Z"),
        workerId: null,
        workerHeartbeatAt: null,
        requesterId: "admin-1",
        requester: { username: "admin", displayName: null },
        teamId: "team-1",
        executionLogs: [],
        targets: [{ id: "tgt-1", status: "FAILED", server: { name: "prod-1", teamId: "team-1" } }],
      },
    ]);
    mockPrisma.$queryRaw.mockResolvedValueOnce([
      {
        id: "tgt-1",
        stdout: "API_KEY=sk-proj-supersecret1234567890",
        stderr: "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456",
      },
    ]);

    const result = await listOperationTaskResult({ limit: 10 }, ADMIN_SESSION);
    const preview = result.tasks[0]?.logPreview?.join("\n") ?? "";
    expect(preview).toContain("[REDACTED");
    expect(preview).not.toContain("supersecret1234567890");
    expect(preview).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
  });
});
