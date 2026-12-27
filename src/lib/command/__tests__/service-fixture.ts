import { afterEach, beforeEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { setPasswordExecutorMode } from "../service-ssh";
import { encryptSshPrivateKey } from "@/lib/ssh/ssh-key-crypto";

export type MockChildProcess = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
};

const { mockPrisma, spawnMock, pendingExecutions } = vi.hoisted(() => ({
  mockPrisma: {
    job: { findMany: vi.fn(async (): Promise<Array<{ payload: unknown }>> => []) },
    commandRequest: {
      count: vi.fn(async () => 0),
      updateMany: vi.fn(),
      create: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
      findUniqueOrThrow: vi.fn(),
    },
    commandTarget: {
      findFirst: vi.fn(),
      updateMany: vi.fn(),
      findMany: vi.fn(async (): Promise<unknown[]> => []),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    serverAgentJob: {
      updateMany: vi.fn(),
      findMany: vi.fn(async () => []),
    },
    commandApproval: {
      create: vi.fn(),
    },
    executionLog: {
      createMany: vi.fn(), findUnique: vi.fn(async () => ({ id: "receipt" })), findMany: vi.fn(async () => []),
      create: vi.fn(),
    },
    auditLog: {
      create: vi.fn(),
    },
    notification: {
      create: vi.fn(),
      count: vi.fn(),
    },
    user: {
      findMany: vi.fn(),
    },
    server: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id })),
      findMany: vi.fn(),
    },
    setting: {
      findUnique: vi.fn(),
      findMany: vi.fn(async (): Promise<Array<{ key: string; value: string }>> => []),
    },
    approvalPolicyOverride: { findMany: vi.fn(async () => []) },
    scheduledTaskRun: { findUnique: vi.fn(async () => null) },
    $transaction: vi.fn(),
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async () => []),
  },
  spawnMock: vi.fn(),
  pendingExecutions: new Set<Promise<void>>(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const mockedModule = {
    ...actual,
    spawn: spawnMock,
  };

  return {
    __esModule: true,
    ...mockedModule,
    default: mockedModule,
  };
});

vi.mock("@/lib/db", () => ({
  prisma: mockPrisma,
  isUniqueViolation: (e: unknown) =>
    typeof e === "object" && e !== null && "code" in e && (e as { code?: string }).code === "P2002",
  isDatabaseUnavailableError: (error: unknown) =>
    error instanceof Error && /P1001|Can't reach database server|PrismaClientInitializationError|database server/i.test(error.message),
}));

// Servers reaching SSH execution always carry a pinned host key (onboarding
// forces it, and the executor now fails closed without one). Stub the pin scan
// so fixtures with hostKeySha256 don't perform real ssh-keyscan network I/O.
vi.mock("@/lib/ssh/known-hosts", () => ({
  scanPinnedKnownHost: vi.fn(async () => "203.0.113.20 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA_test_pinned_line"),
}));
vi.mock("@/lib/auth/command-execution-authz", () => ({ assertRequesterMayExecuteCommand: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/lib/notification/bus", () => ({ getNotificationBus: () => ({ mode: "local", publish: vi.fn() }) }));

// Run the real dispatch on enqueue and track it through teardown so no background SSH work leaks into the next test.
vi.mock("@/lib/command/execution-queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/command/execution-queue")>();
  return {
    ...actual,
    enqueueCommandExecutionJob: vi.fn(async ({ commandRequestId }: { commandRequestId: string; summary?: string }) => {
      const { executeAndFinalizeCommand } = await import("../service-execution");
      const execution = executeAndFinalizeCommand(commandRequestId).then(() => undefined, () => undefined);
      pendingExecutions.add(execution);
      void execution.finally(() => pendingExecutions.delete(execution));
      return { id: "job-test-1", type: actual.COMMAND_EXECUTION_JOB_TYPE, status: "PENDING" };
    }),
  };
});

vi.mock("@/lib/command/execution-worker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/command/execution-worker")>();
  return {
    ...actual,
    runCommandExecutionJobWorkerOnce: vi.fn(async () => false),
    startCommandExecutionWorker: vi.fn(async () => ({ started: true, running: false, timer: null })),
    stopCommandExecutionWorkerForTests: vi.fn(),
  };
});

export { mockPrisma, pendingExecutions, spawnMock };

export const sshCredentials = {
  connectionType: "SSH_KEY",
  password: null,
  teamId: null,
  sshKey: { teamId: null, privateKey: encryptSshPrivateKey("TEST_SSH_PRIVATE_KEY_PLACEHOLDER") },
};

export function setupCommandService() {
  beforeEach(() => {
    vi.useRealTimers();
    // Pin the local sshpass transport so argv assertions are identical on every
    // OS; the ssh2 Windows fallback has its own dispatch tests.
    setPasswordExecutorMode("sshpass");
    vi.stubEnv("COMMAND_EXECUTION_TIMEOUT_MS", undefined);
    vi.stubEnv("COMMAND_OUTPUT_LIMIT_BYTES", undefined);
    vi.stubEnv("COMMAND_EXECUTION_HEARTBEAT_MS", undefined);
    vi.stubEnv("COMMAND_STALE_RUNNING_AFTER_MS", undefined);

    mockPrisma.setting.findUnique.mockResolvedValue(null);
    mockPrisma.auditLog.create.mockResolvedValue({ id: "audit_1" });
    mockPrisma.notification.create.mockResolvedValue({
      id: "notif_1",
      userId: "u1",
      type: "command",
      title: "t",
      message: "m",
      createdAt: new Date(),
      readAt: null,
      teamId: null,
    });
    mockPrisma.user.findMany.mockResolvedValue([]);
    mockPrisma.server.findMany.mockImplementation(async (args: { where?: { id?: { in?: string[] } } }) => {
      const ids = args?.where?.id?.in ?? [];
      // A target creation accepts: a stored login and a pinned host key.
      return ids.map((id: string) => ({ id, connectionType: "SSH_KEY", sshKeyId: "key_1", hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000" }));
    });
    mockPrisma.notification.count.mockResolvedValue(0);
    // The rollout reads a request's targets in a transaction to reserve the queued ones, and reads those back by id
    // (the rows a test gives commandTarget.findMany). They are queued at the first read and all reserved at once, so
    // every later read finds them settled.
    const rolloutReads = new Set<string>();
    const rolloutTx = { ...mockPrisma, commandRequest: { ...mockPrisma.commandRequest,
      findUnique: async (args: { where: { id: string }; select?: { targets?: unknown } }) => {
        if (!args.select?.targets) return mockPrisma.commandRequest.findUnique(args);
        const rows = ((await mockPrisma.commandTarget.findMany.getMockImplementation()?.()) ?? []) as Array<{ id: string }>;
        const queued = !rolloutReads.has(args.where.id);
        rolloutReads.add(args.where.id);
        return { id: args.where.id, status: "RUNNING", executionEpoch: 0, canaryFirst: false, maxConcurrency: 5, stopOnFailure: false,
          haltReason: null, idempotencyKey: null, policyEvidence: null,
          targets: rows.map((row, dispatchOrder) => ({ id: row.id, dispatchOrder, status: queued ? "APPROVED" : "COMPLETED",
            exitCode: queued ? null : 0, outcomeUnknown: false, skipReason: null, sshDispatchedAt: null })) };
      } } };
    mockPrisma.$transaction.mockImplementation(async (callback: (tx: typeof mockPrisma) => unknown) => callback(rolloutTx as typeof mockPrisma));
    mockPrisma.commandRequest.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.commandTarget.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.serverAgentJob.updateMany.mockResolvedValue({ count: 0 });
    // Default live target preflight for executeTarget: still runnable.
    mockPrisma.commandTarget.findUnique.mockImplementation(async (args: { where?: { id?: string } }) => ({
      id: args?.where?.id ?? "target_unknown",
      status: "RUNNING",
      commandRequest: { status: "RUNNING", approvals: [] },
    }));
    // enqueueApprovedCommandExecution re-checks request is still RUNNING after claim.
    mockPrisma.commandRequest.findUnique.mockImplementation(async (args: { where?: { id?: string } }) => ({
      id: args?.where?.id ?? "req_unknown",
      status: "RUNNING",
      title: "t",
      requesterId: "u_1",
      teamId: null,
      targets: [{ id: "target_1", status: "RUNNING" }],
    }));
    mockPrisma.commandRequest.findUniqueOrThrow.mockImplementation(async (args: { where?: { id?: string } }) => ({
      id: args?.where?.id ?? "req_unknown",
      status: "COMPLETED",
      title: "t",
      requesterId: "u_1",
      teamId: null,
    }));
    spawnMock.mockImplementation(() => {
      const child = new EventEmitter() as MockChildProcess;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn(() => true);
      queueMicrotask(() => {
        child.stdout.emit("data", Buffer.from("ok\n"));
        child.emit("close", 0);
      });
      return child;
    });
  });

  afterEach(async () => {
    // Restore real timers FIRST: a test that installed fake timers and did not
    // undo it leaves any still-pending execution unable to advance, so awaiting
    // it below would hang until the hook's 10s budget expires.
    vi.useRealTimers();
    setPasswordExecutorMode("auto");
    const pending = [...pendingExecutions];
    pendingExecutions.clear();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 2_000); }),
      ]);
    } finally {
      clearTimeout(timer);
      vi.unstubAllEnvs();
    }
  });
}
