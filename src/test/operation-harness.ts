/**
 * One mocked database and process layer for tests that drive commands, scheduled tasks, deployments, quick
 * services and operation-task lists through their services. `vi.mock` factories are hoisted above the file's
 * imports, so a test reaches the harness through the hoisted `h`:
 *
 *   const h = await vi.hoisted(async () => (await import("@/test/operation-harness")).createOperationHarness());
 *   vi.mock("@/lib/db", () => h.modules.db());
 *   beforeEach(() => resetOperationHarness(h));
 */
import { vi } from "vitest";

export type AnyFn = (...args: any[]) => any;

type ImportOriginal = <T>() => Promise<T>;

/** `$queryRaw` receives a Prisma.sql object (`.sql`, `.values`) or a tagged template's strings. */
export function sqlText(first: unknown) {
  if (first && typeof first === "object" && "sql" in first && "values" in first) {
    const sql = first as { sql: string; values: unknown[] };
    return { text: sql.sql, values: sql.values };
  }
  if (Array.isArray(first)) return { text: (first as string[]).join("?"), values: [] as unknown[] };
  return { text: String(first), values: [] as unknown[] };
}

export function createOperationHarness() {
  const fn = () => vi.fn<(...args: any[]) => any>();
  const prisma: Record<string, any> = {
    scheduledTask: { findMany: fn(), findUnique: fn(), update: fn(), updateMany: fn(), findUniqueOrThrow: fn() },
    scheduledTaskRun: { createMany: fn(), findUniqueOrThrow: fn(), findFirst: fn() },
    commandRequest: {
      findFirst: fn(), findUnique: fn(), findUniqueOrThrow: fn(), findMany: fn(), create: fn(), count: fn(), deleteMany: fn(), groupBy: fn(),
    },
    commandTarget: { findMany: fn() },
    commandApproval: { create: fn() },
    executionLog: { createMany: fn(), findMany: fn() },
    server: { findMany: fn(), findUnique: fn(), findFirst: fn() },
    deploymentRun: {
      findFirst: fn(), findMany: fn(), create: fn(), update: fn(), updateMany: fn(), findUniqueOrThrow: fn(), deleteMany: fn(), groupBy: fn(), count: fn(),
    },
    deploymentSnapshot: { create: fn() },
    deploymentRollbackRun: { findMany: fn(), findFirst: fn(), create: fn(), update: fn(), updateMany: fn() },
    commandTemplate: { findFirst: fn() },
    quickService: { findUnique: fn(), findMany: fn(), update: fn(), updateMany: fn(), delete: fn(), create: fn() },
    job: { findMany: fn(), groupBy: fn() },
    downloadTask: { findMany: fn(), deleteMany: fn(), groupBy: fn() },
    syncJob: { findMany: fn(), groupBy: fn() },
    backupRecord: { findMany: fn(), groupBy: fn() },
    storageNode: { findMany: fn() },
    aiHostedAction: { findMany: fn() },
    $transaction: fn(),
    $queryRaw: fn(),
    $executeRaw: fn(),
  };
  const state = {
    prisma,
    createCommandRequest: fn(),
    enqueueApproved: fn(),
    writeAuditLog: fn(),
    dockerExec: fn(),
    dockerRun: fn(),
    assertContainerStarted: fn(),
    ownedContainer: fn(),
    statDockerHostPaths: fn(),
    resolveTarget: fn(),
    lstatSync: fn(),
    rm: fn(),
    hostDirs: new Map<string, { dev: bigint; ino: bigint }>(),
    claimNextJob: fn(),
    heartbeatJob: fn(),
    completeJob: fn(),
    failJob: fn(),
    /** How many job-lease checks (SELECT … FROM jobs … FOR UPDATE) still find the lease held. */
    leaseChecksLeft: { value: Number.POSITIVE_INFINITY },
    leaseQueries: [] as Array<{ text: string; values: unknown[] }>,
    tailRows: [] as unknown[],
  };
  /** Module replacements, one per `vi.mock` of a test file. */
  const modules = {
    db: () => ({ prisma: state.prisma, isUniqueViolation: () => false }),
    commandService: () => ({ createCommandRequest: state.createCommandRequest }),
    commandExecution: () => ({ enqueueApprovedCommandExecution: state.enqueueApproved, cancelActiveCommandChild: vi.fn() }),
    notification: () => ({
      notifyCommandPending: vi.fn(async () => undefined), notifyCommandResult: vi.fn(async () => undefined),
      notifyScheduledTaskTrouble: vi.fn(async () => undefined), createNotification: vi.fn(async () => undefined),
    }),
    operationTaskEvents: () => ({ publishOperationTasksUpdated: vi.fn() }),
    auditLog: () => ({ writeAuditLog: state.writeAuditLog, auditUserAction: vi.fn(), auditSystemAction: vi.fn() }),
    commandExecutionAuthz: () => ({ assertRequesterMayExecuteCommand: vi.fn(async () => ({ ok: true })) }),
    ownerSession: () => ({ loadJobOwnerSession: vi.fn(), loadApiTokenOwnerSession: vi.fn() }),
    advisoryLock: () => ({
      acquireAdvisoryLock: vi.fn(async () => async () => undefined),
      tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined),
      lockForTransaction: vi.fn(async () => undefined),
    }),
    approvalPolicySettings: async () => {
      const policy = await vi.importActual<typeof import("@/lib/command/approval-policy")>("@/lib/command/approval-policy");
      const { DEFAULT_APPROVAL_POLICIES } = await vi.importActual<typeof import("@/lib/settings/command-policy")>("@/lib/settings/command-policy");
      return {
        getScopedApprovalPolicies: vi.fn(async ({ targets }: { targets: Parameters<typeof policy.resolveScopedApprovalPolicies>[2] }) =>
          policy.resolveScopedApprovalPolicies(DEFAULT_APPROVAL_POLICIES, [], targets)),
        getApprovalPolicySettings: vi.fn(async () => DEFAULT_APPROVAL_POLICIES),
      };
    },
    targetAvailability: async (importOriginal: ImportOriginal) => ({
      ...await importOriginal<typeof import("@/lib/command/target-availability")>(),
      OPERATION_TARGET_SELECT: {},
      operationTargetAvailability: () => ({ available: true, reason: null }),
    }),
    jobService: () => ({
      claimNextJob: state.claimNextJob, heartbeatJob: state.heartbeatJob, completeJob: state.completeJob, failJob: state.failJob,
      enqueueJob: vi.fn(), pruneCompletedJobsByType: vi.fn(),
    }),
    nodeFs: async (importOriginal: ImportOriginal) => {
      const actual = await importOriginal<typeof import("node:fs")>();
      return { ...actual, default: { ...actual, lstatSync: state.lstatSync }, lstatSync: state.lstatSync };
    },
    nodeFsPromises: async (importOriginal: ImportOriginal) => {
      const actual = await importOriginal<typeof import("node:fs/promises")>();
      return { ...actual, default: { ...actual, rm: state.rm }, rm: state.rm };
    },
    runtimeSettings: () => ({ getOperationTaskListLimit: vi.fn(async () => 100) }),
    storageAccess: () => ({
      assertStorageAccess: vi.fn(async () => ({ allowed: true })),
      getStorageAccessCapabilityKey: vi.fn(() => "k"),
      getStorageAccessCapabilities: vi.fn(async () => new Map()),
    }),
    syncCrud: () => ({
      syncVisibility: vi.fn(() => ({})),
      visibleSyncPaths: vi.fn(async () => () => true),
      filterSyncHistory: vi.fn((rows: unknown[]) => rows),
    }),
  };
  return { ...state, modules };
}

export type OperationHarness = ReturnType<typeof createOperationHarness>;

/** Fresh mocks and defaults before each test: leases held, writes succeed, no host directories. */
export function resetOperationHarness(h: OperationHarness) {
  vi.clearAllMocks();
  for (const delegate of Object.values(h.prisma)) {
    if (delegate && typeof delegate === "object") for (const mock of Object.values(delegate)) (mock as ReturnType<typeof vi.fn>).mockReset?.();
  }
  h.prisma.$transaction.mockReset().mockImplementation(async (arg: unknown) =>
    typeof arg === "function" ? (arg as AnyFn)(h.prisma) : Promise.all(arg as unknown[]));
  h.leaseChecksLeft.value = Number.POSITIVE_INFINITY;
  h.prisma.quickService.updateMany.mockResolvedValue({ count: 1 });
  h.prisma.aiHostedAction.findMany.mockResolvedValue([]);
  h.leaseQueries.length = 0;
  h.tailRows = [];
  h.prisma.$queryRaw.mockReset().mockImplementation(async (first: unknown, ...values: unknown[]) => {
    const { text } = sqlText(first);
    if (/FROM jobs/.test(text)) {
      h.leaseQueries.push({ text, values });
      if (h.leaseChecksLeft.value <= 0) return [];
      h.leaseChecksLeft.value -= 1;
      return [{ id: values[0] }];
    }
    if (/FROM command_targets/.test(text)) return h.tailRows;
    return [{ id: values[0] }];
  });
  h.prisma.$executeRaw.mockResolvedValue(0);
  h.writeAuditLog.mockReset().mockResolvedValue(undefined);
  h.dockerExec.mockReset().mockResolvedValue("");
  h.dockerRun.mockReset().mockResolvedValue({ stdout: "c".repeat(64), stderr: "" });
  h.assertContainerStarted.mockReset().mockResolvedValue("running");
  h.ownedContainer.mockReset().mockResolvedValue(null);
  h.resolveTarget.mockReset().mockResolvedValue({ kind: "local" });
  h.hostDirs.clear();
  h.lstatSync.mockReset().mockImplementation((path: string) => {
    const entry = h.hostDirs.get(path);
    if (!entry) throw Object.assign(new Error(`ENOENT: lstat '${path}'`), { code: "ENOENT" });
    return { ...entry, isSymbolicLink: () => false, isDirectory: () => true };
  });
  h.rm.mockReset().mockImplementation(async (path: string) => { h.hostDirs.delete(path); });
  h.statDockerHostPaths.mockReset().mockImplementation(async (_target: unknown, paths: string[]) => paths.map((path) => {
    const entry = h.hostDirs.get(path);
    return entry ? { device: String(entry.dev), inode: String(entry.ino), type: "directory" } : null;
  }));
  h.createCommandRequest.mockReset();
  h.enqueueApproved.mockReset().mockResolvedValue(true);
  h.claimNextJob.mockReset();
  h.heartbeatJob.mockReset().mockResolvedValue({ count: 1 });
  h.completeJob.mockReset().mockResolvedValue({ count: 1 });
  h.failJob.mockReset().mockResolvedValue({ count: 1 });
}
