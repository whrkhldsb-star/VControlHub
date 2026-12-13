/**
 * Wave A / W3 — shard 3 regressions: commands, scheduled tasks, deployments, quick services and output masking.
 *
 * 1. P1 A scheduled command could run after its task was deleted or switched to `approvalRequired`: the task row is
 *    now locked (FOR UPDATE) and re-checked in the request's own transaction, before the request is written, and the
 *    request's approval comes from that locked row. Any change rolls the whole transaction back.
 * 2. P1 Retrying a completed deployment after retention pruned its command re-executed it: a run that left PENDING (or
 *    is linked) is never submitted again, the link is written in the command's own transaction, and retention keeps a
 *    command an unlinked run can still claim by key.
 * 3. P1 Rollback ran on servers the deployment never reached: rollback targets come from per-target dispatch evidence,
 *    an empty set is refused, and retention keeps a FAILED deployment's command (its targets are that evidence).
 * 4. P1 Rolling back someone else's deployment exposed its command body: a rollback's text belongs to the snapshot
 *    author, not to whoever started it, in command list, detail and operation-task views.
 * 5. P2 A quick-service worker kept replacing a container after losing its job lease: every destructive Docker step
 *    re-checks the lease, and state writes and audit entries are written under the job row's lock.
 * 6. P2 Hub-host uninstall reported data deleted while the host directory stayed on disk: each directory is proven to
 *    be the daemon's own (device/inode via a helper container) before the container is removed, or the uninstall is
 *    refused; deletion is verified and the job reports what was actually removed.
 * 7. P2 Output previews leaked secrets when the SQL tail cut off `PASSWORD=` or a PEM BEGIN line: SQL returns a
 *    bounded window plus cut / inside-key flags, the window is masked as a whole and its partial first run dropped
 *    before the tail is taken.
 * 8. P2 Deployment history exposed target server ids outside the viewer's scope: run, snapshot and rollback-attempt
 *    lists keep only servers the viewer may read in the run's customer.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type AnyFn = (...args: any[]) => any;

const h = vi.hoisted(() => {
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
    $transaction: fn(),
    $queryRaw: fn(),
    $executeRaw: fn(),
  };
  return {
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
    rmSync: fn(),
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
});

vi.mock("@/lib/db", () => ({ prisma: h.prisma, isUniqueViolation: () => false }));
vi.mock("@/lib/command/service", () => ({ createCommandRequest: h.createCommandRequest }));
vi.mock("@/lib/command/service-execution", () => ({ enqueueApprovedCommandExecution: h.enqueueApproved, cancelActiveCommandChild: vi.fn() }));
vi.mock("@/lib/notification/service", () => ({
  notifyCommandPending: vi.fn(async () => undefined), notifyCommandResult: vi.fn(async () => undefined),
  notifyTaskConsecutiveFailed: vi.fn(async () => undefined), createNotification: vi.fn(async () => undefined),
}));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
vi.mock("@/lib/auth/audit-log", () => ({ writeAuditLog: h.writeAuditLog, auditUserAction: vi.fn(), auditSystemAction: vi.fn() }));
vi.mock("@/lib/auth/command-execution-authz", () => ({ assertRequesterMayExecuteCommand: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/lib/auth/owner-session", () => ({ loadJobOwnerSession: vi.fn(), loadApiTokenOwnerSession: vi.fn() }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
  tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined),
  lockForTransaction: vi.fn(async () => undefined),
}));
vi.mock("@/lib/command/approval-policy-settings", async () => {
  const policy = await vi.importActual<typeof import("@/lib/command/approval-policy")>("@/lib/command/approval-policy");
  const { DEFAULT_APPROVAL_POLICIES } = await vi.importActual<typeof import("@/lib/settings/command-policy")>("@/lib/settings/command-policy");
  return {
    getScopedApprovalPolicies: vi.fn(async ({ targets }: { targets: Parameters<typeof policy.resolveScopedApprovalPolicies>[2] }) =>
      policy.resolveScopedApprovalPolicies(DEFAULT_APPROVAL_POLICIES, [], targets)),
    getApprovalPolicySettings: vi.fn(async () => DEFAULT_APPROVAL_POLICIES),
  };
});
vi.mock("../target-availability", async (importOriginal) => ({
  ...await importOriginal<typeof import("../target-availability")>(),
  OPERATION_TARGET_SELECT: {},
  operationTargetAvailability: () => ({ available: true, reason: null }),
}));
vi.mock("@/lib/job/service", () => ({
  claimNextJob: h.claimNextJob, heartbeatJob: h.heartbeatJob, completeJob: h.completeJob, failJob: h.failJob,
  enqueueJob: vi.fn(), pruneCompletedJobsByType: vi.fn(),
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, default: { ...actual, lstatSync: h.lstatSync, rmSync: h.rmSync }, lstatSync: h.lstatSync, rmSync: h.rmSync };
});
vi.mock("@/lib/settings/runtime", () => ({ getOperationTaskListLimit: vi.fn(async () => 100) }));
vi.mock("@/lib/storage/access-control", () => ({
  assertStorageAccess: vi.fn(async () => ({ allowed: true })),
  getStorageAccessCapabilityKey: vi.fn(() => "k"),
  getStorageAccessCapabilities: vi.fn(async () => new Map()),
}));
vi.mock("@/lib/sync/service-crud", () => ({
  syncVisibility: vi.fn(() => ({})),
  visibleSyncPaths: vi.fn(async () => () => true),
  filterSyncHistory: vi.fn((rows: unknown[]) => rows),
}));
import { getCommandRequestDetailForViewer, listCommandRequestPage } from "@/lib/command/service-requests";
import { resolveCommandBodyOwners } from "@/lib/audit/command-title";
import { fetchTargetOutputTails, maskedTailFromWindow } from "@/lib/command/target-output";
import { listOperationTaskResult } from "@/lib/operation-task/service";

/** `$queryRaw` receives a Prisma.sql object (`.sql`, `.values`) or a tagged template's strings. */
function sqlText(first: unknown) {
  if (first && typeof first === "object" && "sql" in first && "values" in first) {
    const sql = first as { sql: string; values: unknown[] };
    return { text: sql.sql, values: sql.values };
  }
  if (Array.isArray(first)) return { text: (first as string[]).join("?"), values: [] as unknown[] };
  return { text: String(first), values: [] as unknown[] };
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const delegate of Object.values(h.prisma)) {
    if (delegate && typeof delegate === "object") for (const mock of Object.values(delegate)) (mock as ReturnType<typeof vi.fn>).mockReset?.();
  }
  h.prisma.$transaction.mockReset().mockImplementation(async (arg: unknown) =>
    typeof arg === "function" ? (arg as AnyFn)(h.prisma) : Promise.all(arg as unknown[]));
  h.leaseChecksLeft.value = Number.POSITIVE_INFINITY;
  h.prisma.quickService.updateMany.mockResolvedValue({ count: 1 });
  h.leaseQueries.length = 0;
  h.tailRows = [];
  h.prisma.$queryRaw.mockReset().mockImplementation(async (first: unknown, ...values: unknown[]) => {
    const { text, values: sqlValues } = sqlText(first);
    if (/FROM jobs/.test(text)) {
      h.leaseQueries.push({ text, values });
      if (h.leaseChecksLeft.value <= 0) return [];
      h.leaseChecksLeft.value -= 1;
      return [{ id: values[0] }];
    }
    if (/FROM command_targets/.test(text)) return h.tailRows;
    void sqlValues;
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
  h.rmSync.mockReset().mockImplementation((path: string) => { h.hostDirs.delete(path); });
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
});

/* ── 4. A rollback's text belongs to the deployment author ───────────────── */

describe("P1: starting someone else's rollback does not expose its command text", () => {
  const peer = { userId: "peer", roles: ["operator" as const], currentTeamId: "team_a", permissions: ["command:read", "deploy:run", "deploy:read", "server:read", "command:create"] as never[] };
  const author = { userId: "author", roles: ["operator" as const], currentTeamId: "team_a", permissions: ["command:read", "server:read", "deploy:read"] as never[] };
  const rollbackRow = {
    id: "cmd-rb", title: "Rollback deployment: Web", command: "undo --token TOPSECRET", reason: "bad deploy", status: "COMPLETED",
    initiatedByType: "ASSISTANT", origin: "DEPLOYMENT_ROLLBACK", idempotencyKey: "deployment-rollback:rb1", requesterId: "peer", teamId: "team_a",
    createdAt: new Date("2026-11-30T00:00:00Z"), updatedAt: new Date("2026-11-30T00:00:00Z"),
    requester: { id: "peer", username: "peer", displayName: null }, scheduledTaskRuns: [], approvals: [], _count: { targets: 1 },
    targets: [{ id: "t1", status: "COMPLETED", server: { id: "srv1", name: "web-1", host: "10.0.0.1", port: 22, teamId: "team_a" } }],
    executionLogs: [],
  };
  const ownRow = { ...rollbackRow, id: "cmd-own", title: "Mine", command: "ls /srv", origin: "USER_UI", idempotencyKey: null };

  beforeEach(() => {
    h.prisma.deploymentRollbackRun.findMany.mockResolvedValue([
      { id: "rb1", commandRequestId: "cmd-rb", snapshot: { createdBy: "author" }, sourceRun: { createdBy: "author" } },
    ]);
  });

  it("resolves the body owner of a rollback to the snapshot author (null when untraceable)", async () => {
    const owners = await resolveCommandBodyOwners([
      rollbackRow as never, ownRow as never,
      { id: "cmd-lost", requesterId: "peer", origin: "DEPLOYMENT_ROLLBACK", idempotencyKey: "deployment-rollback:gone" },
    ]);
    expect(owners.get("cmd-rb")).toBe("author");
    expect(owners.get("cmd-own")).toBe("peer");
    expect(owners.get("cmd-lost")).toBeNull();
  });

  it("hides the text and the output from the teammate who started the rollback (detail)", async () => {
    h.prisma.commandRequest.findFirst.mockResolvedValue(rollbackRow);
    const detail = await getCommandRequestDetailForViewer(peer, "cmd-rb");
    expect(detail).toMatchObject({ command: "", commandHidden: true, executionLogs: [], latestLog: null });
    expect(detail!.targets[0]).toMatchObject({ stdout: null, stderr: null, exitCode: null });
    expect(JSON.stringify(detail)).not.toContain("TOPSECRET");
    expect(h.prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("still shows the text to the deployment author", async () => {
    h.prisma.commandRequest.findFirst.mockResolvedValue(rollbackRow);
    h.prisma.commandTarget.findMany.mockResolvedValue([{ id: "t1", exitCode: 0 }]);
    const detail = await getCommandRequestDetailForViewer(author, "cmd-rb");
    expect(detail).toMatchObject({ command: "undo --token TOPSECRET", commandHidden: false });
  });

  it("hides the text in the command list too, while the viewer's own commands stay readable", async () => {
    h.prisma.commandRequest.findMany.mockImplementation(async ({ where }: { where: { AND: Array<Record<string, any>> } }) =>
      where.AND.some((clause) => clause.status?.in) ? [rollbackRow, ownRow] : []);
    h.prisma.commandRequest.count.mockResolvedValue(0);
    const page = await listCommandRequestPage(peer);
    const byId = new Map(page.requests.map((row) => [row.id, row]));
    expect(byId.get("cmd-rb")).toMatchObject({ command: "", commandHidden: true });
    expect(byId.get("cmd-own")).toMatchObject({ command: "ls /srv", commandHidden: false });
    expect(JSON.stringify(page)).not.toContain("TOPSECRET");
  });

  it("does not let the operation-task center inspect or re-run it either", async () => {
    for (const source of ["job", "downloadTask", "syncJob", "backupRecord", "deploymentRun"] as const) {
      h.prisma[source].findMany.mockResolvedValue([]);
      h.prisma[source].groupBy?.mockResolvedValue([]);
    }
    h.prisma.deploymentRun.count.mockResolvedValue(0);
    h.prisma.commandRequest.groupBy.mockResolvedValue([]);
    h.prisma.commandRequest.findMany.mockResolvedValue([{ ...rollbackRow, workerId: null, workerHeartbeatAt: null }]);
    const { tasks } = await listOperationTaskResult({ limit: 10 }, { ...peer, permissions: [...peer.permissions, "task:read"] as never[] });
    expect(tasks.find((task) => task.sourceId === "cmd-rb")).toMatchObject({ canInspectCommand: false, canRerunCommand: false });
    expect(h.prisma.$queryRaw).not.toHaveBeenCalled();
  });
});

/* ── 7. Masked tails never start inside a secret ─────────────────────────── */

describe("P2: output previews are masked before the tail is cut", () => {
  it("drops a secret value whose PASSWORD= name the cut left outside the window", () => {
    const window = "supersecretvalue1234567890\nnext line\nlast line";
    expect(maskedTailFromWindow(window, true, false, 1024)).toBe("\nnext line\nlast line");
    // The same text not cut keeps its (harmless) first line.
    expect(maskedTailFromWindow("plain first\nnext", false, false, 1024)).toBe("plain first\nnext");
  });

  it("drops the rest of a spaced assignment whose name was cut", () => {
    expect(maskedTailFromWindow("SWORD = hunter2hunter2 trailing words\nok", true, false, 1024)).toBe(" trailing words\nok");
    expect(maskedTailFromWindow("abc Bearer\nabcdefghijklmnopqrstuvwxyz0123\nok", true, false, 1024)).not.toContain("abcdefghijklmnop");
  });

  it("redacts a private key whose BEGIN line the cut dropped, through its END line", () => {
    const window = "AAAAB3NzaC1yc2EAAAADAQABAAABAQ\nMIIEpAIBAAKCAQEAsecretbody\n-----END RSA PRIVATE KEY-----\nafter";
    expect(maskedTailFromWindow(window, true, true, 1024)).toBe("[REDACTED PRIVATE KEY]\nafter");
    expect(maskedTailFromWindow("MIIEpAIBAAKCAQEAsecretbody\nmore", true, true, 1024)).toBe("[REDACTED PRIVATE KEY]");
  });

  it("masks whole windows and only then keeps the last characters", () => {
    const window = "x".repeat(50) + "\nAPI_KEY=abcdefghijklmnop\n" + "y".repeat(10);
    const tail = maskedTailFromWindow(window, false, false, 30)!;
    expect(tail.length).toBe(30);
    expect(tail).not.toContain("abcdefghijklmnop");
    expect(maskedTailFromWindow(null, true, true, 10)).toBeNull();
  });

  it("asks SQL for a bounded window with cut and inside-key flags and masks every row", async () => {
    const leaked = "hunter2hunter2hunter2 tail of the previous line\nuseful output";
    h.tailRows = [
      // What the old `right(stdout, n)` tail looked like: it began inside DB_PASSWORD=<value>.
      { id: "t1", stdout: leaked, stdout_cut: true, stdout_inside_key: false, stderr: "MIIEsecret\n-----END PRIVATE KEY-----\nerr", stderr_cut: true, stderr_inside_key: true },
    ];
    const tails = await fetchTargetOutputTails(["t1"], { userId: "u1", roles: ["admin"], currentTeamId: null }, 1024);
    const { text, values } = sqlText(h.prisma.$queryRaw.mock.calls[0]![0]);
    expect(text).toContain("right(v.txt");
    expect(text).toContain("CROSS JOIN LATERAL");
    expect(text).toMatch(/reverse\(left\(v\.txt/);
    expect(values).toContain(1024 + 2048);
    expect(tails.get("t1")).toEqual({ stdout: " tail of the previous line\nuseful output", stderr: "[REDACTED PRIVATE KEY]\nerr" });
  });
});
