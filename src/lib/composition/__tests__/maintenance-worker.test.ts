import { beforeEach, describe, expect, it, vi } from "vitest";
import { KNOWN_JOB_TYPES } from "../maintenance-job-types";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  scrubPayload: vi.fn(),
  settingFindUnique: vi.fn(),
  auditLogFindMany: vi.fn(),
  updateMany: vi.fn(),
  deleteMany: vi.fn(),
  recoverStaleRunningJobs: vi.fn(async (
    _options: { staleBefore: Date; heartbeatStaleBefore?: Date },
  ): Promise<{ count: number; recovered: string[]; failed: string[] }> => ({
    count: 0,
    recovered: [],
    failed: [],
  })),
  pruneTerminalJobs: vi.fn(async (_options?: { olderThan?: Date }) => ({ count: 0 })),
  pruneCompletedJobsByType: vi.fn(async (_options?: { type?: string; keepLatest?: number }) => ({ count: 0 })),
  pruneExpiredRevokedSessions: vi.fn(async (_now?: Date) => ({ count: 0 })),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    $transaction<T>(fn: (tx: unknown) => T) { return fn(this); },
    setting: { findUnique: mocks.settingFindUnique, deleteMany: vi.fn(async () => ({ count: 0 })) },
    auditLog: { findMany: mocks.auditLogFindMany },
    job: {
      findMany: mocks.findMany,
      updateMany: mocks.updateMany,
      deleteMany: mocks.deleteMany,
    },
  },
}));

vi.mock("@/lib/config/env", () => ({
  config: { app: { hostname: "test-host" }, audit: { retentionDays: 365, pruneBatchSize: 100 } },
}));

vi.mock("@/lib/logging", () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock("@/lib/job/service", () => ({
  recoverStaleRunningJobs: mocks.recoverStaleRunningJobs,
}));

vi.mock("@/lib/job/service-maintenance", () => ({
  pruneTerminalJobs: mocks.pruneTerminalJobs,
  pruneCompletedJobsByType: mocks.pruneCompletedJobsByType,
}));

vi.mock("@/lib/job/events", () => ({
  pruneJobEvents: vi.fn(async () => ({ count: 0 })),
}));
vi.mock("@/lib/quick-service/payload-scrub", () => ({ scrubQuickServiceJobPayloadSecrets: mocks.scrubPayload }));

vi.mock("@/lib/files/extraction-journal", () => ({
  pruneExpiredExtractionIntents: vi.fn(async () => ({ count: 0 })),
}));

// The maintenance tick also reaps stale VPS backups and sweeps expired upload
// sessions; stub both so this unit test stays isolated from those modules
// (and their config reads) and only exercises the job-maintenance logic.
vi.mock("@/lib/backup/vps-backup-service", () => ({
  abandonStaleRunningVpsBackupRecords: vi.fn(async () => ({ abandoned: 0, ids: [] })),
  abandonStalePendingVpsBackupRecords: vi.fn(async () => ({ abandoned: 0, ids: [] })),
}));

vi.mock("@/lib/backup/service", () => ({
  abandonStaleRunningBackupRecords: vi.fn(async () => ({ abandoned: 0, ids: [] })),
}));

vi.mock("@/lib/storage/agent-file-queue", () => ({ sweepExpiredFileAgentCalls: vi.fn(async () => ({ count: 0 })) }));

vi.mock("@/lib/upload/finalization-lease", () => ({ recoverInterruptedFinalizations: vi.fn(async () => 0) }));

vi.mock("@/lib/upload/service", () => ({
  sweepExpiredMediaUploadSessions: vi.fn(async () => 0),
}));

vi.mock("@/lib/auth/session-revocation", () => ({
  pruneExpiredRevokedSessions: mocks.pruneExpiredRevokedSessions,
}));

vi.mock("@/lib/downloads/relay-cleanup", () => ({ sweepTerminalRelays: vi.fn(async () => {}) }));
vi.mock("@/lib/downloads/reconcile", () => ({
  reconcileStaleRunningDownloadTasks: vi.fn(async () => ({ completed: 0, failed: 0, ids: [] })),
}));

const {
  abandonOrphanPendingJobs,
  startJobMaintenanceWorker,
  stopJobMaintenanceWorkerForTests,
} = await import("../maintenance-worker");

describe("abandonOrphanPendingJobs", () => {
  beforeEach(() => {
    mocks.findMany.mockReset();
    mocks.updateMany.mockReset();
    mocks.recoverStaleRunningJobs.mockReset();
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.recoverStaleRunningJobs.mockResolvedValue({ count: 0, recovered: [], failed: [] });
  });

  it("cancels unknown job types after soft timeout", async () => {
    mocks.findMany.mockResolvedValueOnce([
      { id: "j1", attempts: 0, type: "playbook.command", updatedAt: new Date(Date.now() - 2 * 24 * 3600_000), title: "orphan" },
    ]);

    const result = await abandonOrphanPendingJobs({ olderThanMs: 24 * 3600_000, hardOrphanMs: 7 * 24 * 3600_000 });
    expect(result.cancelled).toBe(1);
    expect(result.ids).toEqual(["j1"]);
    expect(mocks.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "j1", status: "PENDING", attempts: 0, updatedAt: expect.any(Date), OR: expect.any(Array) }),
        data: expect.objectContaining({
          status: "CANCELLED",
          errorMessage: expect.stringContaining("no consumer"),
        }),
      }),
    );
  });

  it("cancels known types only after hard orphan window", async () => {
    mocks.findMany.mockResolvedValueOnce([
      { id: "j3", type: "playbook.run", createdAt: new Date(Date.now() - 8 * 24 * 3600_000), title: "ancient" },
    ]);
    const result = await abandonOrphanPendingJobs({ olderThanMs: 24 * 3600_000, hardOrphanMs: 7 * 24 * 3600_000 });
    expect(result.cancelled).toBe(1);
    expect(result.ids).toEqual(["j3"]);
  });

  it("exempts ITSM outbox heads from both abandonment windows", async () => {
    mocks.findMany.mockResolvedValueOnce([]);
    await abandonOrphanPendingJobs();
    expect(mocks.findMany.mock.calls[0]?.[0].where.OR).toMatchObject([
      { type: { notIn: expect.arrayContaining(["itsm.outbound", "playbook.run", "playbook.trigger.tick"]) } },
      { type: { not: "itsm.outbound" } },
    ]);
  });

  it("scrubs only winning cancellations in the same transaction", async () => {
    const quickService = { type: "quick_service.lifecycle", attempts: 0, updatedAt: new Date(0) };
    mocks.findMany.mockResolvedValueOnce([{ ...quickService, id: "claimed" }, { ...quickService, id: "orphan" }]);
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await abandonOrphanPendingJobs()).toEqual({ cancelled: 1, ids: ["orphan"] });
    expect(mocks.scrubPayload).toHaveBeenCalledExactlyOnceWith("orphan", expect.objectContaining({ job: expect.objectContaining({ updateMany: mocks.updateMany }) }));
  });

  // Drift guard: KNOWN_JOB_TYPES is maintained by hand (importing
  // WORKER_REGISTRY here would create a cycle), so a renamed/typo'd job type
  // silently turns real jobs into "orphan type" rows that get CANCELLED after
  // 24h. `quick_service.lifecycle` was mis-spelled with a hyphen exactly this
  // way. Scan the source for every declared job-type constant instead.
  it("covers every *_JOB_TYPE constant declared in the source tree", async () => {
    const { readFileSync, readdirSync, statSync } = await import("node:fs");
    const { join, resolve } = await import("node:path");

    const srcRoot = resolve(__dirname, "../../..");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        if (entry === "node_modules" || entry === "__tests__") continue;
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) files.push(full);
      }
    };
    walk(srcRoot);

    const declared = new Set<string>();
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/_JOB_TYPE(?:_[A-Z]+)?\s*=\s*"([a-z0-9._-]+)"/g)) {
        if (match[1]) declared.add(match[1]);
      }
    }

    expect(declared.size).toBeGreaterThan(10);
    expect(declared.has("media.scan")).toBe(true);
    const missing = [...declared].filter((type) => !KNOWN_JOB_TYPES.has(type)).sort();
    expect(missing).toEqual([]);
  });

  it("skips audit deletion for this tick if the policy lookup fails", async () => {
    mocks.findMany.mockResolvedValueOnce([]);
    mocks.settingFindUnique.mockRejectedValue(new Error("DB unavailable"));
    mocks.auditLogFindMany.mockClear();
    try {
      await startJobMaintenanceWorker({ intervalMs: 60_000 });
      await vi.waitFor(() => expect(mocks.settingFindUnique).toHaveBeenCalledWith({
        where: { key: "retention.auditLogDays" }, select: { value: true },
      }));
      expect(mocks.auditLogFindMany).not.toHaveBeenCalled();
    } finally {
      stopJobMaintenanceWorkerForTests();
    }
  });

  it("startup tick also recovers stale RUNNING leases", async () => {
    mocks.findMany.mockResolvedValueOnce([]);
    mocks.recoverStaleRunningJobs.mockResolvedValueOnce({
      count: 1,
      recovered: ["stale-a"],
      failed: [],
    });
    await startJobMaintenanceWorker({ intervalMs: 60_000 });
    // Allow the fire-and-forget startup tick to settle.
    await new Promise((r) => setTimeout(r, 20));
    expect(mocks.recoverStaleRunningJobs).toHaveBeenCalledWith(
      expect.objectContaining({
        handlers: { onExhausted: expect.any(Function), afterCommit: expect.any(Function) },
        staleBefore: expect.any(Date),
        heartbeatStaleBefore: expect.any(Date),
      }),
    );
    const { sweepExpiredFileAgentCalls } = await import("@/lib/storage/agent-file-queue");
    expect(sweepExpiredFileAgentCalls).toHaveBeenCalled();
    const recoveryOptions = mocks.recoverStaleRunningJobs.mock.calls[0]?.[0];
    expect(recoveryOptions?.heartbeatStaleBefore).toBeInstanceOf(Date);
    if (!recoveryOptions?.heartbeatStaleBefore) throw new Error("missing heartbeat fallback cutoff");
    expect(
      recoveryOptions.staleBefore.getTime() - recoveryOptions.heartbeatStaleBefore.getTime(),
    ).toBe(6 * 60 * 60 * 1000);
    stopJobMaintenanceWorkerForTests();
  });

  it("startup tick reaps stale RUNNING LOCAL backup records", async () => {
    mocks.findMany.mockResolvedValueOnce([]);
    const { abandonStaleRunningBackupRecords } = await import("@/lib/backup/service");
    await startJobMaintenanceWorker({ intervalMs: 60_000 });
    await new Promise((r) => setTimeout(r, 20));
    expect(vi.mocked(abandonStaleRunningBackupRecords)).toHaveBeenCalled();
    stopJobMaintenanceWorkerForTests();
  });

  it("startup tick sweeps terminal FAILED/CANCELLED jobs fleet-wide", async () => {
    mocks.findMany.mockResolvedValueOnce([]);
    mocks.pruneTerminalJobs.mockClear();
    mocks.pruneTerminalJobs.mockResolvedValueOnce({ count: 12 });
    await startJobMaintenanceWorker({ intervalMs: 60_000 });
    await new Promise((r) => setTimeout(r, 20));
    expect(mocks.pruneTerminalJobs).toHaveBeenCalledTimes(1);
    expect(mocks.pruneTerminalJobs).toHaveBeenCalledWith();
    stopJobMaintenanceWorkerForTests();
  });

  it("startup tick prunes expired single-device session revocations, and a failure spares later steps", async () => {
    mocks.findMany.mockResolvedValueOnce([]);
    mocks.pruneExpiredRevokedSessions.mockClear();
    mocks.pruneExpiredRevokedSessions.mockRejectedValueOnce(new Error("DB unavailable"));
    mocks.settingFindUnique.mockClear();
    await startJobMaintenanceWorker({ intervalMs: 60_000 });
    await new Promise((r) => setTimeout(r, 20));
    expect(mocks.pruneExpiredRevokedSessions).toHaveBeenCalledTimes(1);
    // runStep isolates the failing sweep; the audit-log prune after it still runs.
    expect(mocks.settingFindUnique).toHaveBeenCalledWith({
      where: { key: "retention.auditLogDays" }, select: { value: true },
    });
    stopJobMaintenanceWorkerForTests();
  });

  it("startup tick prunes COMPLETED history for high-frequency types without an in-worker prune", async () => {
    mocks.findMany.mockResolvedValueOnce([]);
    mocks.pruneCompletedJobsByType.mockClear();
    await startJobMaintenanceWorker({ intervalMs: 60_000 });
    await new Promise((r) => setTimeout(r, 20));
    const prunedTypes = mocks.pruneCompletedJobsByType.mock.calls.map(
      ([options]) => (options as { type: string }).type,
    );
    // Types whose own workers already prune (download.execute, playbook.run,
    // alert.evaluate, health.sample, …) must NOT be doubled up here.
    expect(prunedTypes).toContain("command.execution");
    expect(prunedTypes).toContain("media.scan");
    expect(prunedTypes).toContain("storage.sftp-sync");
    expect(prunedTypes).toContain("storage.file-operation");
    expect(prunedTypes).toContain("backup.create");
    expect(prunedTypes).toContain("cost.snapshot");
    expect(prunedTypes).toContain("itsm.outbound");
    expect(prunedTypes).not.toContain("download.execute");
    expect(prunedTypes).not.toContain("playbook.run");
    for (const [options] of mocks.pruneCompletedJobsByType.mock.calls) {
      expect((options as { keepLatest?: number }).keepLatest).toBe(25);
    }
    stopJobMaintenanceWorkerForTests();
  });
});
