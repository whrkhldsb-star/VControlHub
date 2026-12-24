import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { commandLog } from "../execution-log-messages";
import { setPasswordExecutorMode } from "../service-ssh";

type MockChildProcess = EventEmitter & {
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

// The command execution path now goes through the durable
// jobs table. In production the actual SSH dispatch is performed by
// startCommandExecutionWorker() when the job worker claims the row. In
// these unit tests we mock the new module to behave like the old
// fire-and-forget shim: enqueue is a no-op record, and we synchronously
// kick off the real executeAndFinalizeCommand so the existing
// `vi.waitFor(() => expect(spawnMock).toHaveBeenCalled())` assertions
// keep working without rewriting every test.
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

import { createCommandRequest, listCommandRequests, reviewCommandRequest, cancelCommandRequest, recoverQueuedApprovedCommandRequests } from "../service";
import { encryptSshPrivateKey } from "@/lib/ssh/ssh-key-crypto";

const sshCredentials = {
  connectionType: "SSH_KEY",
  password: null,
  teamId: null,
  sshKey: { teamId: null, privateKey: encryptSshPrivateKey("TEST_SSH_PRIVATE_KEY_PLACEHOLDER") },
};

describe("command service execution flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    // Pin the local sshpass transport so argv assertions are identical on every
    // OS; the ssh2 Windows fallback has its own dispatch tests.
    setPasswordExecutorMode("sshpass");
    delete process.env.COMMAND_EXECUTION_TIMEOUT_MS;
    delete process.env.COMMAND_OUTPUT_LIMIT_BYTES;
    delete process.env.COMMAND_EXECUTION_HEARTBEAT_MS;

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
    // Clear before awaiting. The previous order (`await` then `clear`) meant a
    // single execution that never settled failed this hook AND stayed in the set,
    // so every later test in the file failed its own afterEach too — 35 of the 37
    // tests here reported "Test timed out" because of one leaked promise.
    pendingExecutions.clear();
    await Promise.race([
      Promise.allSettled(pending),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
  });

  it("enqueues user-initiated execution without blocking the API caller", async () => {
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_user_1",
      status: "APPROVED",
      targets: [{ id: "target_1" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_1",
        server: {
          id: "srv_1",
          name: "hk-prod-1",
          host: "203.0.113.10",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "uptime" },
      },
    ]);
    mockPrisma.commandRequest.update.mockResolvedValue({ id: "req_user_1", status: "RUNNING" });
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_user_1", targets: [{ id: "target_1", status: "COMPLETED" }] });

    const result = await createCommandRequest({
      title: "Run uptime",
      command: "uptime",
      reason: "Check status",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_1"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });

    expect(result.requiresApproval).toBe(false);
    expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          commandRequestId: "req_user_1",
          status: "PENDING_APPROVAL",
        },
        data: { status: "APPROVED" },
      }),
    );
    expect(mockPrisma.executionLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          commandRequestId: "req_user_1",
          summary: expect.stringMatching(/SSH|队列|queue/i),
        }),
      }),
    );
    expect(mockPrisma.commandTarget.update).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    await vi.waitFor(() => {
      expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: "target_1" }),
          data: expect.objectContaining({ status: "COMPLETED" }),
        }),
      );
      expect(mockPrisma.commandRequest.updateMany).toHaveBeenCalledWith({
        where: { id: "req_user_1", status: { in: ["RUNNING", "APPROVED"] } },
        data: { status: "COMPLETED", workerId: null, workerHeartbeatAt: null },
      });
    });
  });

  it("returns the created request when enqueuing fails, leaving it for the maintenance worker", async () => {
    // The row is committed APPROVED and the maintenance worker enqueues it:
    // throwing told callers nothing was created (deployments and AI actions
    // were marked failed, an API retry created a second command).
    mockPrisma.commandRequest.create.mockResolvedValue({ id: "req_enqueue_fail", status: "APPROVED", targets: [{ id: "target_1" }] });
    mockPrisma.commandRequest.updateMany.mockRejectedValueOnce(new Error("connection reset"));

    const result = await createCommandRequest({
      title: "Run uptime",
      command: "uptime",
      reason: "Check status",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_1"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });

    expect(result).toMatchObject({ id: "req_enqueue_fail", status: "APPROVED", requiresApproval: false });
  });

  it("keeps user-authored approval requests pending without enqueueing execution", async () => {
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_user_approval_1",
      status: "PENDING_APPROVAL",
      targets: [{ id: "target_approval_1" }],
    });

    const result = await createCommandRequest({
      title: "Restart nginx after review",
      command: "systemctl restart nginx",
      requesterId: "u_1",
      submissionMode: "user",
      approvalRequired: true,
      serverIds: ["srv_1"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });

    expect(result.requiresApproval).toBe(true);
    expect(mockPrisma.commandRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          initiatedByType: "USER",
          status: "PENDING_APPROVAL",
        }),
      }),
    );
    expect(mockPrisma.commandTarget.updateMany).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("refreshes RUNNING command requests while background SSH execution is still active", async () => {
    vi.useFakeTimers();
    // 5_000 is `runtime.commandExecutionHeartbeatMs`'s declared min. An env
    // override below the min is clamped up to it (getRuntimeSettingFallback),
    // so a smaller value here would silently leave the real interval at 5s and
    // the advance below would assert nothing.
    process.env.COMMAND_EXECUTION_HEARTBEAT_MS = "5000";
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_heartbeat_1",
      status: "APPROVED",
      targets: [{ id: "target_heartbeat" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_heartbeat",
        server: {
          id: "srv_heartbeat",
          name: "long-node",
          host: "203.0.113.21",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "sleep 5" },
      },
    ]);
    let heartbeatChild!: MockChildProcess;
    spawnMock.mockImplementationOnce(() => {
      heartbeatChild = new EventEmitter() as MockChildProcess;
      heartbeatChild.stdout = new EventEmitter();
      heartbeatChild.stderr = new EventEmitter();
      heartbeatChild.kill = vi.fn(() => true);
      return heartbeatChild;
    });
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_heartbeat_1", targets: [{ id: "target_heartbeat", status: "COMPLETED" }] });

    await createCommandRequest({
      title: "Long command with heartbeat",
      command: "sleep 5",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_heartbeat"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    const heartbeatCallsBeforeInterval = mockPrisma.commandRequest.updateMany.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);

    expect(mockPrisma.commandRequest.updateMany.mock.calls.length).toBeGreaterThan(heartbeatCallsBeforeInterval);
    expect(mockPrisma.commandRequest.updateMany).toHaveBeenCalledWith({
      where: { id: "req_heartbeat_1", status: { in: ["RUNNING", "CANCELLING"] } },
      data: {
        updatedAt: expect.any(Date),
        workerId: expect.any(String),
        workerHeartbeatAt: expect.any(Date),
      },
    });

    heartbeatChild.emit("close", 0);
    await vi.waitFor(() =>
      expect(mockPrisma.commandRequest.updateMany).toHaveBeenCalledWith({
        where: { id: "req_heartbeat_1", status: { in: ["RUNNING", "APPROVED"] } },
        data: { status: "COMPLETED", workerId: null, workerHeartbeatAt: null },
      }),
    );
    const callsAfterFinish = mockPrisma.commandRequest.updateMany.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3000);
    expect(mockPrisma.commandRequest.updateMany.mock.calls.length).toBe(callsAfterFinish);
    // Hand the clock back before the hook awaits this request's execution promise.
    vi.useRealTimers();
  });

  it("decrypts stored server password before password SSH execution", async () => {
    const { encryptServerPassword } = await import("@/lib/ssh/ssh-key-crypto");
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_pw_1",
      status: "APPROVED",
      targets: [{ id: "target_pw_1" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_pw_1",
        server: {
          id: "srv_pw_1",
          name: "pw-prod-1",
          host: "203.0.113.20",
          port: 22,
          username: "admin",
          connectionType: "PASSWORD",
          password: encryptServerPassword("plain-secret"),
          sshKey: null,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "uptime" },
      },
    ]);
    mockPrisma.commandRequest.update.mockResolvedValue({ id: "req_pw_1", status: "RUNNING" });
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_pw_1", targets: [{ id: "target_pw_1", status: "COMPLETED" }] });

    await createCommandRequest({
      title: "Run uptime",
      command: "uptime",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_pw_1"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledWith(
      "sshpass",
      // Pinned host key → StrictHostKeyChecking=yes with a real known-hosts file.
      expect.arrayContaining(["-e", "ssh", "-o", "StrictHostKeyChecking=yes", "-o", "LogLevel=ERROR"]),
      expect.objectContaining({
        env: expect.objectContaining({ SSHPASS: "plain-secret" }),
      }),
    ));
    // Destination must be terminated by `--` so a `-`-leading identifier cannot
    // be reinterpreted as a local ssh option (argv-injection guard).
    const pwArgs = spawnMock.mock.calls.at(-1)?.[1] as string[];
    expect(pwArgs).toContain("--");
    expect(pwArgs.indexOf("--")).toBeLessThan(pwArgs.indexOf("admin@203.0.113.20"));
    expect(pwArgs).not.toContain("UserKnownHostsFile=/dev/null");
  });

  it("routes pinned SSH execution through a verified known-hosts file with a -- destination guard", async () => {
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_known_hosts_1",
      status: "APPROVED",
      targets: [{ id: "target_known_hosts_1" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_known_hosts_1",
        server: {
          id: "srv_known_hosts_1",
          name: "prod-node",
          host: "203.0.113.20",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "uptime" },
      },
    ]);
    mockPrisma.commandRequest.update.mockResolvedValue({ id: "req_known_hosts_1", status: "RUNNING" });
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_known_hosts_1", targets: [{ id: "target_known_hosts_1", status: "COMPLETED" }] });

    await createCommandRequest({
      title: "Run uptime",
      command: "uptime",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_known_hosts_1"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledWith(
      "ssh",
      // Pinned key → strict checking; never the unpinned /dev/null accept-new fallback.
      expect.arrayContaining(["-o", "StrictHostKeyChecking=yes", "-o", "LogLevel=ERROR"]),
      expect.any(Object),
    ));
    const args = spawnMock.mock.calls.at(-1)?.[1] as string[];
    expect(args).not.toContain("UserKnownHostsFile=/dev/null");
    // `--` precedes the destination so a hostile identifier can't become an ssh option.
    expect(args).toContain("--");
    expect(args.indexOf("--")).toBeLessThan(args.indexOf("root@203.0.113.20"));
    await vi.waitFor(() => expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: "target_known_hosts_1" }) }),
    ));
  });

  it("fails closed (no SSH) when a DIRECT target has no pinned host key", async () => {
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_nopin_1",
      status: "APPROVED",
      targets: [{ id: "target_nopin_1" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_nopin_1",
        server: {
          id: "srv_nopin_1",
          name: "unpinned-node",
          host: "203.0.113.30",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: null,
        },
        commandRequest: { command: "uptime" },
      },
    ]);
    mockPrisma.commandRequest.update.mockResolvedValue({ id: "req_nopin_1", status: "RUNNING" });
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_nopin_1", targets: [{ id: "target_nopin_1", status: "FAILED" }] });

    await createCommandRequest({
      title: "Run uptime",
      command: "uptime",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_nopin_1"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });

    // No SSH subprocess is ever spawned, and the target is marked FAILED.
    await vi.waitFor(() => expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "target_nopin_1" }),
        data: expect.objectContaining({ status: "FAILED" }),
      }),
    ));
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("normalizes duplicate command targets before creating approval/execution rows", async () => {
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_dedupe_1",
      status: "PENDING_APPROVAL",
      targets: [{ id: "target_srv_1" }, { id: "target_srv_2" }],
    });

    await createCommandRequest({
      title: "Run maintenance",
      command: "uptime",
      requesterId: "u_1",
      submissionMode: "assistant",
      serverIds: [" srv_1 ", "srv_1", "", "srv_2", " srv_2 "],
    }, undefined, undefined, undefined, { origin: "AI_CHAT" });

    expect(mockPrisma.commandRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          targets: {
            create: [
              { serverId: "srv_1", status: "PENDING_APPROVAL", dispatchOrder: 0 },
              { serverId: "srv_2", status: "PENDING_APPROVAL", dispatchOrder: 1 },
            ],
          },
        }),
      }),
    );
  });

  it("rejects command requests when target normalization leaves no servers", async () => {
    await expect(createCommandRequest({
      title: "Run maintenance",
      command: "uptime",
      requesterId: "u_1",
      submissionMode: "assistant",
      serverIds: ["", "   "],
    }, undefined, undefined, undefined, { origin: "AI_CHAT" })).rejects.toThrow("At least 1 target server must be selected");

    expect(mockPrisma.commandRequest.create).not.toHaveBeenCalled();
  });

  it("quarantines null-team callers to null-team servers (no cross-team command exec)", async () => {
    // Scope-aware server mock: only return a server when the where-clause team
    // filter matches the server's own teamId (mirrors real Prisma behaviour).
    const serverTeam: Record<string, string | null> = { srv_team_a: "team-a" };
    mockPrisma.server.findMany.mockImplementation(
      async (args: { where?: { id?: { in?: string[] }; teamId?: string | null } }) => {
        const ids = args?.where?.id?.in ?? [];
        const teamFilter = args?.where?.teamId;
        return ids
          .filter((id) => teamFilter === undefined || serverTeam[id] === teamFilter)
          .map((id) => ({
            id,
            enabled: true,
            onboardingStatus: "READY",
            managementMode: "SSH",
            agentLastSeenAt: null,
            connectionType: "PASSWORD",
            password: "x",
            sshKeyId: null,
            metricSnapshots: [{ isOnline: true, createdAt: new Date() }],
          }));
      },
    );

    // Null-team playbook worker path: no session, teamId null → must NOT reach
    // a team-A server. The scope collapses to { teamId: null }, which srv_team_a
    // (teamId "team-a") does not satisfy, so the target is out of scope.
    await expect(
      createCommandRequest({
        title: "Playbook step",
        command: "rm -rf /",
        requesterId: "u_attacker",
        submissionMode: "user",
        teamId: null,
        serverIds: ["srv_team_a"],
      }, undefined, undefined, undefined, { origin: "USER_UI" }),
    ).rejects.toThrow();

    expect(mockPrisma.commandRequest.create).not.toHaveBeenCalled();
  });

  it("marks command request as failed when only some targets complete", async () => {
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_partial_1",
      status: "APPROVED",
      targets: [{ id: "target_ok" }, { id: "target_fail" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_ok",
        server: {
          id: "srv_ok",
          name: "ok-node",
          host: "203.0.113.11",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "deploy" },
      },
      {
        id: "target_fail",
        server: {
          id: "srv_fail",
          name: "bad-node",
          host: "203.0.113.12",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "deploy" },
      },
    ]);
    spawnMock
      .mockImplementationOnce(() => {
        const child = new EventEmitter() as MockChildProcess;
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = vi.fn(() => true);
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from("ok\n"));
          child.emit("close", 0);
        });
        return child;
      })
      .mockImplementationOnce(() => {
        const child = new EventEmitter() as MockChildProcess;
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = vi.fn(() => true);
        queueMicrotask(() => {
          child.stderr.emit("data", Buffer.from("failed\n"));
          child.emit("close", 1);
        });
        return child;
      });
    mockPrisma.commandRequest.update.mockResolvedValue({ id: "req_partial_1", status: "RUNNING" });
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_partial_1", targets: [{ id: "target_ok", status: "COMPLETED" }, { id: "target_fail", status: "FAILED" }] });

    await createCommandRequest({
      title: "Deploy",
      command: "deploy",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_ok", "srv_fail"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });

    await vi.waitFor(() =>
      expect(mockPrisma.commandRequest.updateMany).toHaveBeenCalledWith({
        where: { id: "req_partial_1", status: { in: ["RUNNING", "APPROVED"] } },
        data: { status: "FAILED", workerId: null, workerHeartbeatAt: null },
      }),
    );
    expect(mockPrisma.executionLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          commandRequestId: "req_partial_1", serverId: null,
          summary: commandLog("requestsPage.log.partial", { completed: 1, total: 2 }),
        }),
      }),
    );
  });

  it("executes multiple SSH targets concurrently so one slow server does not block later targets", async () => {
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_parallel_1",
      status: "APPROVED",
      targets: [{ id: "target_slow" }, { id: "target_fast" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_slow",
        server: {
          id: "srv_slow",
          name: "slow-node",
          host: "203.0.113.21",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "deploy" },
      },
      {
        id: "target_fast",
        server: {
          id: "srv_fast",
          name: "fast-node",
          host: "203.0.113.22",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "deploy" },
      },
    ]);
    let slowChild!: MockChildProcess;
    spawnMock.mockImplementation((_, args) => {
      const child = new EventEmitter() as MockChildProcess;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn(() => true);

      if (Array.isArray(args) && args.includes("root@203.0.113.21")) {
        slowChild = child;
        return child;
      }

      queueMicrotask(() => {
        child.stdout.emit("data", Buffer.from("fast ok\n"));
        child.emit("close", 0);
      });
      return child;
    });
    mockPrisma.commandRequest.update.mockResolvedValue({ id: "req_parallel_1", status: "RUNNING" });
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_parallel_1", targets: [{ id: "target_slow", status: "COMPLETED" }, { id: "target_fast", status: "COMPLETED" }] });

    await createCommandRequest({
      title: "Deploy in parallel",
      command: "deploy",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_slow", "srv_fast"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });

    await vi.waitFor(() =>
      expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: "target_fast" }),
          data: expect.objectContaining({ status: "COMPLETED" }),
        }),
      ),
    );
    expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "target_slow" }),
      data: expect.objectContaining({ executionChannel: "SSH" }),
    }));
    expect(mockPrisma.commandTarget.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "target_slow" }),
      data: expect.objectContaining({ finishedAt: expect.any(Date) }),
    }));
    expect(mockPrisma.commandRequest.updateMany).not.toHaveBeenCalledWith({
      where: { id: "req_parallel_1", status: { in: ["RUNNING", "APPROVED"] } },
      data: { status: "COMPLETED", workerId: null, workerHeartbeatAt: null },
    });

    slowChild.stdout.emit("data", Buffer.from("slow ok\n"));
    slowChild.emit("close", 0);

    await vi.waitFor(() =>
      expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: "target_slow" }),
          data: expect.objectContaining({ status: "COMPLETED" }),
        }),
      ),
    );
    await vi.waitFor(() =>
      expect(mockPrisma.commandRequest.updateMany).toHaveBeenCalledWith({
        where: { id: "req_parallel_1", status: { in: ["RUNNING", "APPROVED"] } },
        data: { status: "COMPLETED", workerId: null, workerHeartbeatAt: null },
      }),
    );
  });

  it("recovers approved commands left queued after a prior process exits before scheduling execution", async () => {
    mockPrisma.commandRequest.findMany.mockResolvedValue([{ id: "req_queued_1" }]);
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_queued_1",
        server: {
          id: "srv_queued_1",
          name: "queued-node",
          host: "203.0.113.30",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "uptime" },
      },
    ]);
    mockPrisma.commandRequest.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_queued_1", targets: [{ id: "target_queued_1", status: "COMPLETED" }] });

    const result = await recoverQueuedApprovedCommandRequests();

    expect(result).toEqual({ enqueued: 1 });
    expect(mockPrisma.commandRequest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: "APPROVED" },
        orderBy: { updatedAt: "asc" },
        take: 20,
      }),
    );
    expect(mockPrisma.commandRequest.updateMany).toHaveBeenCalledWith({
      where: { id: "req_queued_1", status: "APPROVED" },
      data: {
        status: "RUNNING",
        workerId: expect.any(String),
        workerHeartbeatAt: expect.any(Date),
      },
    });
    expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          commandRequestId: "req_queued_1",
          status: "PENDING_APPROVAL",
        },
        data: { status: "APPROVED" },
      }),
    );
    expect(mockPrisma.executionLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          commandRequestId: "req_queued_1",
          summary: commandLog("requestsPage.log.requeued"),
        }),
      }),
    );
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
  });

  it("does not schedule duplicate background execution when an approved command was already claimed", async () => {
    mockPrisma.commandRequest.findMany.mockResolvedValue([{ id: "req_claimed_1" }]);
    mockPrisma.commandRequest.updateMany.mockResolvedValue({ count: 0 });

    const result = await recoverQueuedApprovedCommandRequests();

    expect(result).toEqual({ enqueued: 0 });
    expect(mockPrisma.commandTarget.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.executionLog.create).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("kills long-running SSH commands and marks the target failed with timeout output", async () => {
    vi.useFakeTimers();
    // 5_000 is `runtime.commandExecutionTimeoutMs`'s declared min; a smaller
    // override is clamped up to it, so the advance below must match the min.
    process.env.COMMAND_EXECUTION_TIMEOUT_MS = "5000";
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_timeout_1",
      status: "APPROVED",
      targets: [{ id: "target_timeout" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_timeout",
        server: {
          id: "srv_timeout",
          name: "slow-node",
          host: "203.0.113.13",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "sleep 3600" },
      },
    ]);
    let timeoutChild!: MockChildProcess;
    spawnMock.mockImplementationOnce(() => {
      timeoutChild = new EventEmitter() as MockChildProcess;
      timeoutChild.stdout = new EventEmitter();
      timeoutChild.stderr = new EventEmitter();
      timeoutChild.kill = vi.fn(() => {
        timeoutChild.emit("close", null);
        return true;
      });
      return timeoutChild;
    });
    mockPrisma.commandRequest.update.mockResolvedValue({ id: "req_timeout_1", status: "RUNNING" });
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_timeout_1", targets: [{ id: "target_timeout", status: "FAILED" }] });

    await createCommandRequest({
      title: "Slow command",
      command: "sleep 3600",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_timeout"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(5000);

    await vi.waitFor(() => expect(timeoutChild.kill).toHaveBeenCalledWith("SIGTERM"));
    await vi.waitFor(() =>
      expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: "target_timeout" }),
        data: expect.objectContaining({
          status: "FAILED",
          exitCode: 124,
          stderr: expect.stringContaining("terminated"),
        }),
      }),
    );
    await vi.waitFor(() =>
      expect(mockPrisma.commandRequest.updateMany).toHaveBeenCalledWith({
        where: { id: "req_timeout_1", status: { in: ["RUNNING", "APPROVED"] } },
        data: { status: "FAILED", workerId: null, workerHeartbeatAt: null },
      }),
    );
  });

  it("cancels running command requests and terminates active SSH children", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce({
      id: "req_cancel_1",
      status: "RUNNING",
      targets: [{ id: "target_cancel", status: "RUNNING" }],
    });
    mockPrisma.commandRequest.findUnique
      .mockResolvedValueOnce({ id: "req_cancel_1", targets: [{ id: "target_cancel" }] });
    mockPrisma.commandRequest.update.mockResolvedValue({ id: "req_cancel_1", status: "CANCELLED" });
    mockPrisma.commandRequest.findUniqueOrThrow.mockResolvedValue({ id: "req_cancel_1", status: "CANCELLED" });
    let runningChild!: MockChildProcess;
    spawnMock.mockImplementationOnce(() => {
      runningChild = new EventEmitter() as MockChildProcess;
      runningChild.stdout = new EventEmitter();
      runningChild.stderr = new EventEmitter();
      runningChild.kill = vi.fn(() => {
        runningChild.emit("close", null);
        return true;
      });
      return runningChild;
    });
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_cancel_1",
      status: "APPROVED",
      targets: [{ id: "target_cancel" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_cancel",
        server: {
          id: "srv_cancel",
          name: "cancel-node",
          host: "203.0.113.15",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "sleep 3600" },
      },
    ]);

    await createCommandRequest({
      title: "Long command",
      command: "sleep 3600",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_cancel"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());

    await cancelCommandRequest({ commandRequestId: "req_cancel_1", actorId: "u_2", reason: "wrong window" });

    expect(runningChild.kill).toHaveBeenCalledWith("SIGTERM");
    expect(mockPrisma.commandRequest.updateMany).toHaveBeenCalledWith({
      where: {
        id: "req_cancel_1",
        status: "RUNNING",
      },
      data: { status: "CANCELLING", cancellationSource: "OPERATOR" },
    });
    expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith({
      where: {
        commandRequestId: "req_cancel_1",
        status: { in: ["PENDING_APPROVAL", "APPROVED"] },
      },
      data: expect.objectContaining({
        status: "CANCELLED",
        exitCode: 130,
        stderr: expect.stringContaining("wrong window"),
      }),
    });
  });

  it("does not rewrite COMPLETED/FAILED to CANCELLED when finalize races cancel", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce({
      id: "req_cancel_stale",
      status: "RUNNING",
      targets: [{ id: "target_stale", status: "RUNNING" }],
    });
    // Concurrent finalize already claimed terminal status — cancel CAS loses.
    mockPrisma.commandRequest.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(
      cancelCommandRequest({
        commandRequestId: "req_cancel_stale",
        actorId: "u_2",
        reason: "too late",
      }),
    ).rejects.toThrow(/已结束，无法取消|ended and cannot be cancelled/i);

    expect(mockPrisma.commandTarget.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ commandRequestId: "req_cancel_stale" }),
        data: expect.objectContaining({ status: "CANCELLED" }),
      }),
    );
    expect(mockPrisma.executionLog.create).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          summary: expect.stringContaining("cancelled by u_2"),
        }),
      }),
    );
  });

  it("does not overwrite CANCELLED target/request status when SSH closes after operator cancel", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce({
      id: "req_cancel_race",
      status: "RUNNING",
      targets: [{ id: "target_cancel_race", status: "RUNNING" }],
    });
    mockPrisma.commandRequest.findUniqueOrThrow.mockResolvedValue({
      id: "req_cancel_race",
      status: "CANCELLED",
    });
    let runningChild!: MockChildProcess;
    spawnMock.mockImplementationOnce(() => {
      runningChild = new EventEmitter() as MockChildProcess;
      runningChild.stdout = new EventEmitter();
      runningChild.stderr = new EventEmitter();
      runningChild.kill = vi.fn(() => {
        // Operator cancel marks CANCELLED before process close arrives.
        mockPrisma.commandRequest.findUnique.mockResolvedValue({
          id: "req_cancel_race",
          status: "CANCELLED",
          title: "Long command",
          requesterId: "u_1",
          teamId: null,
          targets: [{ id: "target_cancel_race", status: "CANCELLED" }],
        });
        mockPrisma.commandTarget.updateMany.mockImplementation(async (args: {
          where?: { id?: string; status?: { in?: string[] } };
          data?: { status?: string };
        }) => {
          // Simulate CAS: target already CANCELLED, so status filter matches 0 rows.
          if (args?.where?.id === "target_cancel_race" && args?.where?.status?.in) {
            return { count: 0 };
          }
          return { count: 1 };
        });
        queueMicrotask(() => runningChild.emit("close", null));
        return true;
      });
      return runningChild;
    });
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_cancel_race",
      status: "APPROVED",
      targets: [{ id: "target_cancel_race" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_cancel_race",
        server: {
          id: "srv_cancel_race",
          name: "cancel-race-node",
          host: "203.0.113.16",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "sleep 3600" },
      },
    ]);
    mockPrisma.commandRequest.findUnique.mockResolvedValue({
      id: "req_cancel_race",
      status: "RUNNING",
      title: "Long command",
      requesterId: "u_1",
      teamId: null,
      targets: [{ id: "target_cancel_race", status: "RUNNING" }],
    });
    mockPrisma.commandRequest.update.mockResolvedValue({
      id: "req_cancel_race",
      status: "CANCELLED",
    });

    await createCommandRequest({
      title: "Long command",
      command: "sleep 3600",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_cancel_race"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());

    await cancelCommandRequest({
      commandRequestId: "req_cancel_race",
      actorId: "u_2",
      reason: "abort window",
    });
    expect(runningChild.kill).toHaveBeenCalledWith("SIGTERM");

    await Promise.allSettled([...pendingExecutions]);

    // Late SSH close must not stamp FAILED/COMPLETED over operator cancel.
    expect(mockPrisma.commandTarget.updateMany.mock.calls).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          data: expect.objectContaining({ status: "FAILED" }),
        }),
      ]),
    );
    expect(mockPrisma.commandRequest.updateMany.mock.calls).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          data: expect.objectContaining({ status: "FAILED" }),
        }),
      ]),
    );
    expect(mockPrisma.executionLog.create).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          commandRequestId: "req_cancel_race",
          summary: expect.stringContaining("requestsPage.log.terminal"),
        }),
      }),
    );
  });

  it("truncates oversized SSH output before persisting target logs", async () => {
    // 4096 is `runtime.commandOutputLimitBytes`'s declared min; anything lower
    // is clamped up to it, so the emitted payload below has to exceed 4 KiB for
    // the truncation branch to run at all.
    process.env.COMMAND_OUTPUT_LIMIT_BYTES = "4096";
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_output_1",
      status: "APPROVED",
      targets: [{ id: "target_output" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_output",
        server: {
          id: "srv_output",
          name: "chatty-node",
          host: "203.0.113.14",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "yes" },
      },
    ]);
    spawnMock.mockImplementationOnce(() => {
      const child = new EventEmitter() as MockChildProcess;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn(() => true);
      queueMicrotask(() => {
        child.stdout.emit("data", Buffer.from("abcdefghij".repeat(500)));
        child.emit("close", 0);
      });
      return child;
    });
    mockPrisma.commandRequest.update.mockResolvedValue({ id: "req_output_1", status: "RUNNING" });
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_output_1", targets: [{ id: "target_output", status: "COMPLETED" }] });

    await createCommandRequest({
      title: "Chatty command",
      command: "yes",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_output"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });

    await vi.waitFor(() =>
      expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: "target_output" }),
        data: expect.objectContaining({
          status: "COMPLETED",
          stdout: expect.stringContaining("output truncated"),
          exitCode: 0,
        }),
      }),
    );
  });

  it("approves assistant request and enqueues execution without blocking review", async () => {
    mockPrisma.commandRequest.findFirst
      .mockResolvedValueOnce({ id: "req_assistant_1", status: "PENDING_APPROVAL", requesterId: "u_1", title: "Restart nginx" });
    mockPrisma.commandRequest.findUnique
      .mockResolvedValueOnce({ id: "req_assistant_1", targets: [{ id: "target_2" }] });
    mockPrisma.commandRequest.update
      .mockResolvedValueOnce({ id: "req_assistant_1", status: "APPROVED" })
      .mockResolvedValueOnce({ id: "req_assistant_1", status: "RUNNING" })
      .mockResolvedValueOnce({ id: "req_assistant_1", status: "COMPLETED" });
    mockPrisma.commandRequest.findUniqueOrThrow.mockResolvedValue({ id: "req_assistant_1", status: "RUNNING" });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_2",
        server: {
          id: "srv_2",
          name: "sg-prod-1",
          host: "198.51.100.7",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "systemctl restart nginx" },
      },
    ]);

    const result = await reviewCommandRequest({
      commandRequestId: "req_assistant_1",
      approverId: "admin_1",
      approved: true,
      comment: "ok",
    });

    expect(result.status).toBe("RUNNING");
    expect(mockPrisma.commandApproval.create).toHaveBeenCalled();
    expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          commandRequestId: "req_assistant_1",
          status: "PENDING_APPROVAL",
        },
        data: { status: "APPROVED" },
      }),
    );
    expect(spawnMock).not.toHaveBeenCalled();
    expect(mockPrisma.executionLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          commandRequestId: "req_assistant_1",
          summary: expect.stringMatching(/SSH|队列|queue/i),
        }),
      }),
    );

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: "target_2" }) }),
    );
  });

  it("does not report a committed approval as failed when enqueuing fails", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce({ id: "req_approve_enqueue", status: "PENDING_APPROVAL", requesterId: "u_1", title: "Restart nginx" });
    // The approval claim commits; the enqueue claim after it fails.
    mockPrisma.commandRequest.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error("connection reset"));
    mockPrisma.commandRequest.findUniqueOrThrow.mockResolvedValueOnce({ id: "req_approve_enqueue", status: "APPROVED" });

    await expect(reviewCommandRequest({
      commandRequestId: "req_approve_enqueue",
      approverId: "admin_1",
      approved: true,
      comment: "ok",
    })).resolves.toMatchObject({ id: "req_approve_enqueue", status: "APPROVED" });
  });

  it("rejects review when command is not pending approval", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValue({ id: "req_done_1", status: "COMPLETED" });

    await expect(
      reviewCommandRequest({
        commandRequestId: "req_done_1",
        approverId: "admin_1",
        approved: false,
        comment: "late review",
      }),
    ).rejects.toThrow("命令请求不在待审批状态");
  });

  it("rejects create when session cannot see target servers (team IDOR)", async () => {
    mockPrisma.server.findMany.mockResolvedValueOnce([{ id: "srv_in_scope" }]);

    await expect(
      createCommandRequest(
        {
          title: "Cross-team shell",
          command: "id",
          requesterId: "u_team_a",
          submissionMode: "user",
          serverIds: ["srv_in_scope", "srv_other_team"],
        },
        {
          userId: "u_team_a",
          roles: ["operator"],
          currentTeamId: "team_a",
        }, undefined, undefined, { origin: "USER_UI" },
      ),
    ).rejects.toThrow();

    expect(mockPrisma.commandRequest.create).not.toHaveBeenCalled();
    expect(mockPrisma.server.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ["srv_in_scope", "srv_other_team"] },
          AND: expect.arrayContaining([{ teamId: "team_a" }]),
        }),
      }),
    );
  });

  it("rejects system create with stamped teamId when targets are outside that team (playbook path)", async () => {
    mockPrisma.server.findMany.mockResolvedValueOnce([{ id: "srv_in_team" }]);

    await expect(
      createCommandRequest({
        title: "Playbook cross-team",
        command: "id",
        requesterId: "u_playbook",
        submissionMode: "user",
        serverIds: ["srv_in_team", "srv_other_team"],
        teamId: "team_a",
      }, undefined, undefined, undefined, { origin: "PLAYBOOK" }),
    ).rejects.toThrow();

    expect(mockPrisma.commandRequest.create).not.toHaveBeenCalled();
    expect(mockPrisma.server.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ["srv_in_team", "srv_other_team"] },
          teamId: "team_a",
        }),
      }),
    );
  });

  it("refuses an internal request that names no origin, whatever its key says", async () => {
    // A playbook's request needs no approval: that must not follow from a key that only looks like a playbook's.
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce(null);
    mockPrisma.server.findMany.mockResolvedValueOnce([{ id: "srv_1", connectionType: "SSH_KEY", sshKeyId: "key_1", hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000" }]);
    await expect(createCommandRequest({
      title: "Reboot", command: "reboot", requesterId: "u_1", submissionMode: "user", serverIds: ["srv_1"], teamId: "team_a",
      idempotencyKey: "playbook:run-1:step:s1:a0",
    })).rejects.toThrow(/origin/);
    expect(mockPrisma.commandRequest.create).not.toHaveBeenCalled();
  });

  it("rejects command creation for a disabled target VPS", async () => {
    mockPrisma.server.findMany.mockResolvedValueOnce([
      { id: "srv_disabled", enabled: false },
    ]);

    await expect(
      createCommandRequest(
        {
          title: "Must not run",
          command: "reboot",
          requesterId: "u_team_a",
          submissionMode: "user",
          serverIds: ["srv_disabled"],
        },
        {
          userId: "u_team_a",
          roles: ["operator"],
          currentTeamId: "team_a",
        }, undefined, undefined, { origin: "USER_UI" },
      ),
    ).rejects.toThrow(/已禁用|disabled/i);

    expect(mockPrisma.commandRequest.create).not.toHaveBeenCalled();
  });

  it("stamps CommandRequest.teamId from session and accepts in-scope servers", async () => {
    mockPrisma.server.findMany.mockResolvedValueOnce([{ id: "srv_1", connectionType: "SSH_KEY", sshKeyId: "key_1", hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000" }]);
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_team_1",
      status: "PENDING_APPROVAL",
      teamId: "team_a",
      targets: [{ id: "t1" }],
    });

    await createCommandRequest(
      {
        title: "Scoped run",
        command: "uptime",
        requesterId: "u_team_a",
        submissionMode: "assistant",
        serverIds: ["srv_1"],
        teamId: "team_attacker_override",
      },
      {
        userId: "u_team_a",
        roles: ["operator"],
        currentTeamId: "team_a",
      }, undefined, undefined, { origin: "AI_CHAT" },
    );

    expect(mockPrisma.commandRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          teamId: "team_a",
        }),
      }),
    );
  });

  it("does not replay another team's command via shared idempotencyKey", async () => {
    mockPrisma.server.findMany.mockResolvedValueOnce([{ id: "srv_1", connectionType: "SSH_KEY", sshKeyId: "key_1", hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000" }]);
    // Scoped findFirst sees nothing for team_a even if the global key exists elsewhere.
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce(null);
    const uniqueError = Object.assign(new Error("Unique constraint failed on the fields: (`idempotencyKey`)"), {
      code: "P2002",
    });
    mockPrisma.commandRequest.create.mockRejectedValueOnce(uniqueError);
    // After P2002, second scoped lookup still finds nothing → ValidationError, not foreign row.
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce(null);

    await expect(
      createCommandRequest(
        {
          title: "Replay attack",
          command: "cat /etc/shadow",
          requesterId: "u_team_a",
          submissionMode: "assistant",
          serverIds: ["srv_1"],
          idempotencyKey: "playbook:shared-key",
        },
        {
          userId: "u_team_a",
          roles: ["operator"],
          currentTeamId: "team_a",
        }, undefined, undefined, { origin: "PLAYBOOK" },
      ),
    ).rejects.toThrow(/Idempotency|幂等/);

    // commandRequestTeamWhere quarantines null-team rows: an operator scoped to
    // team_a replays only team_a's requests, never shared/null-team ones.
    expect(mockPrisma.commandRequest.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          idempotencyKey: "playbook:shared-key",
          teamId: "team_a", requesterId: "u_team_a",
        }),
      }),
    );
  });

  it("replays same-team idempotencyKey without creating a second request", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce({
      id: "req_existing",
      status: "PENDING_APPROVAL",
      teamId: "team_a",
      command: "uptime",
      targets: [{ serverId: "srv_1" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValueOnce([]);

    const result = await createCommandRequest(
      {
        title: "Replay same team",
        command: "uptime",
        requesterId: "u_team_a",
        submissionMode: "assistant",
        serverIds: ["srv_1"],
        idempotencyKey: "playbook:team-a-key",
      },
      {
        userId: "u_team_a",
        roles: ["operator"],
        currentTeamId: "team_a",
      }, undefined, undefined, { origin: "PLAYBOOK" },
    );

    expect(result.targets).toEqual([]);
    expect(mockPrisma.commandTarget.findMany).toHaveBeenCalledWith({
      where: { commandRequestId: "req_existing", server: { AND: [
        { teamId: "team_a" }, expect.objectContaining({ AND: expect.any(Array) }),
      ] } },
      select: { id: true, serverId: true, status: true, dispatchOrder: true, skipReason: true },
      orderBy: [{ dispatchOrder: "asc" }, { id: "asc" }],
    });
    expect(result.id).toBe("req_existing");
    expect(result.requiresApproval).toBe(true);
    expect(mockPrisma.commandRequest.create).not.toHaveBeenCalled();
    expect(mockPrisma.server.findMany).not.toHaveBeenCalled();
  });

  it.each([
    ["different body", "old command", ["srv_a", "srv_b"]],
    ["different targets", "uptime", ["srv_a", "srv_c"]],
  ] as const)("returns conflict on replay with %s, including after a concurrent insert", async (_scenario, command, servers) => {
    const input = { title: "Replay", command: "uptime", requesterId: "user", teamId: "team_a", submissionMode: "assistant" as const, serverIds: ["srv_b", "srv_a"], idempotencyKey: "key" };
    const existing = { id: "req", command, status: "PENDING_APPROVAL", targets: servers.map(serverId => ({ serverId })) };
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce(existing);
    await expect(createCommandRequest(input, undefined, undefined, undefined, { origin: "AI_CHAT" })).rejects.toMatchObject({ status: 409 });
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(existing);
    mockPrisma.commandRequest.create.mockRejectedValueOnce(Object.assign(new Error("concurrent insert"), { code: "P2002" }));
    await expect(createCommandRequest(input, undefined, undefined, undefined, { origin: "AI_CHAT" })).rejects.toMatchObject({ status: 409 });
  });

  it("looks a public key up only in its namespaced form, never as the client sent it", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValue(null);
    mockPrisma.commandRequest.create.mockResolvedValue({ id: "new", status: "PENDING_APPROVAL", targets: [] });
    await createCommandRequest({
      title: "Check", command: "uptime", requesterId: "user", submissionMode: "assistant", serverIds: ["srv"], idempotencyKey: "ai-hosted-action:check",
    }, { userId: "user", roles: ["operator"], currentTeamId: "team" }, "api");
    const lookups = mockPrisma.commandRequest.findFirst.mock.calls.map(([args]) => args.where.idempotencyKey);
    expect(lookups.length).toBeGreaterThan(0);
    expect(lookups.every(key => /^api:[a-f0-9]{64}$/.test(key))).toBe(true);
  });

  it("gives public submissions separate keys per team and requester, including automation-shaped inputs", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValue(null);
    mockPrisma.commandRequest.create.mockResolvedValue({ id: "new", status: "PENDING_APPROVAL", targets: [] });
    for (const [requesterId, currentTeamId] of [["a", "one"], ["b", "one"], ["a", "two"]] as const) {
      await createCommandRequest({
        title: "Check", command: "uptime", submissionMode: "assistant", requesterId, serverIds: ["server"], idempotencyKey: "scheduled-task:fixture:slot",
      }, { userId: requesterId, roles: ["operator"], currentTeamId }, "api");
    }
    const keys = mockPrisma.commandRequest.create.mock.calls.map(([args]) => args.data.idempotencyKey);
    expect(new Set(keys).size).toBe(3);
    expect(keys.every(key => /^api:[a-f0-9]{64}$/.test(key))).toBe(true);
  });

  it("denies approval when any target is outside the reviewer's live server read scope", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce({ id: "req", requesterId: "author", teamId: "team", status: "PENDING_APPROVAL" });
    mockPrisma.commandRequest.updateMany.mockResolvedValueOnce({ count: 0 });
    mockPrisma.commandTarget.findFirst.mockResolvedValueOnce({ id: "hidden" });
    await expect(reviewCommandRequest({ commandRequestId: "req", approverId: "reviewer", approved: true },
      { userId: "reviewer", roles: ["operator"], currentTeamId: "team" })).rejects.toMatchObject({ status: 403 });
    const guard = mockPrisma.commandRequest.updateMany.mock.calls[0]![0].where.targets.every.server;
    expect(JSON.stringify(guard)).toContain("canRead");
    expect(JSON.stringify(guard)).toContain("reviewer");
    expect(mockPrisma.commandApproval.create).not.toHaveBeenCalled();
  });

  it("quarantines cancel/review loads with commandRequestTeamWhere when session is provided", async () => {
    mockPrisma.commandRequest.findFirst.mockReset();
    mockPrisma.commandRequest.findFirst.mockResolvedValue(null);

    await expect(
      cancelCommandRequest({
        commandRequestId: "req_other_team",
        actorId: "u_team_a",
        session: { userId: "u_team_a", roles: ["operator"], currentTeamId: "team_a" },
      }),
    ).rejects.toThrow("命令请求不存在");

    // Null-team rows are quarantined: team_a operator scope is {teamId:"team_a"},
    // not the old shared OR:[team_a, null].
    expect(mockPrisma.commandRequest.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "req_other_team",
          teamId: "team_a",
        }),
      }),
    );

    mockPrisma.commandRequest.findFirst.mockResolvedValue(null);
    await expect(
      reviewCommandRequest(
        {
          commandRequestId: "req_other_team",
          approverId: "u_team_a",
          approved: true,
        },
        { userId: "u_team_a", roles: ["operator"], currentTeamId: "team_a" },
      ),
    ).rejects.toThrow("命令请求不存在");
  });

  it("continues past a full page of requests whose jobs are waiting", async () => {
    const waiting = Array.from({ length: 50 }, (_, i) => ({ id: "queued-" + i, targets: [], workerId: null, workerHeartbeatAt: null }));
    mockPrisma.commandRequest.findMany.mockResolvedValueOnce(waiting).mockResolvedValueOnce([
      { id: "orphan", status: "RUNNING", workerId: "gone", workerHeartbeatAt: null, targets: [{ status: "RUNNING" }] },
    ]);
    mockPrisma.job.findMany.mockResolvedValueOnce(waiting.map(row => ({ payload: { commandRequestId: row.id, executionEpoch: 0 } }))).mockResolvedValueOnce([]);
    mockPrisma.commandRequest.updateMany.mockResolvedValue({ count: 1 });
    const { recoverStaleRunningCommandRequests } = await import("../service");
    expect(await recoverStaleRunningCommandRequests()).toEqual({ recovered: 1 });
    expect(mockPrisma.commandRequest.findMany.mock.calls[1]?.[0].where.id).toEqual({ gt: "queued-49" });
    expect(mockPrisma.commandRequest.updateMany).toHaveBeenCalledTimes(1);
  });

  it("leaves a stale-looking request alone while its execution job is still waiting in the queue", async () => {
    // Queued behind slow commands, it never started, so its heartbeat never moved; it was failed as "lost".
    process.env.COMMAND_STALE_RUNNING_AFTER_MS = "30000";
    process.env.COMMAND_EXECUTION_TIMEOUT_MS = "5000";
    mockPrisma.commandRequest.findMany.mockResolvedValueOnce([
      { id: "req_waiting", workerId: "w", workerHeartbeatAt: new Date("2026-05-30T07:00:00Z"), targets: [{ id: "t1", status: "RUNNING" }] },
      { id: "req_lost", workerId: "w", workerHeartbeatAt: new Date("2026-05-30T07:00:00Z"), targets: [{ id: "t2", status: "RUNNING" }] },
    ]);
    mockPrisma.job.findMany.mockResolvedValueOnce([{ payload: { commandRequestId: "req_waiting", executionEpoch: 0 } }]);
    mockPrisma.commandTarget.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.commandRequest.updateMany.mockResolvedValue({ count: 1 });

    const { recoverStaleRunningCommandRequests } = await import("../service");
    const result = await recoverStaleRunningCommandRequests(new Date("2026-05-30T08:00:00Z"));

    expect(result).toEqual({ recovered: 1 });
    const failedRequestIds = mockPrisma.commandRequest.updateMany.mock.calls.map(([args]) => (args as { where: { id: string } }).where.id);
    expect(failedRequestIds).toEqual(["req_lost"]);
  });

  it("propagates queue failure through the transaction that owns the claim and targets", async () => {
    const queue = await import("@/lib/command/execution-queue");
    vi.mocked(queue.enqueueCommandExecutionJob).mockRejectedValueOnce(new Error("jobs table unavailable"));
    mockPrisma.$transaction.mockImplementationOnce(async (callback: (tx: typeof mockPrisma) => unknown) => callback(mockPrisma));
    mockPrisma.commandRequest.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.commandTarget.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_unqueued", status: "RUNNING" });
    mockPrisma.executionLog.create.mockResolvedValue({});

    const { enqueueApprovedCommandExecution } = await import("../service-execution");
    await expect(enqueueApprovedCommandExecution("req_unqueued", "queued")).rejects.toThrow("jobs table unavailable");

    expect(queue.enqueueCommandExecutionJob).toHaveBeenCalledWith({ commandRequestId: "req_unqueued", summary: "queued" }, mockPrisma);
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it("recovers stale running command requests that lost their in-process worker", async () => {
    // A worker may still be using the previous ten-minute heartbeat interval.
    process.env.COMMAND_STALE_RUNNING_AFTER_MS = "30000";
    process.env.COMMAND_EXECUTION_TIMEOUT_MS = "5000";
    const now = new Date("2026-05-30T08:00:00Z");
    mockPrisma.commandRequest.findMany.mockResolvedValueOnce([
      {
        id: "req_stale_1",
        workerId: "worker-lost-1",
        workerHeartbeatAt: new Date("2026-05-30T07:38:00Z"),
        targets: [{ id: "target_stale", status: "RUNNING" }],
      },
    ]);
    mockPrisma.commandTarget.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.commandRequest.updateMany.mockResolvedValue({ count: 1 });

    const { recoverStaleRunningCommandRequests } = await import("../service");
    const result = await recoverStaleRunningCommandRequests(now);

    expect(result).toEqual({ recovered: 1 });
    expect(mockPrisma.commandRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        status: { in: ["RUNNING", "CANCELLING"] },
        OR: [
          { workerHeartbeatAt: { lt: new Date("2026-05-30T07:40:00Z") } },
          { workerHeartbeatAt: null, updatedAt: { lt: new Date("2026-05-30T07:40:00Z") } },
        ],
      },
      take: 50,
    }));
    expect(mockPrisma.commandRequest.updateMany).toHaveBeenCalledWith({
      where: { id: "req_stale_1", status: "RUNNING", workerId: "worker-lost-1", workerHeartbeatAt: new Date("2026-05-30T07:38:00Z") },
      data: { status: "FAILED", workerId: null, workerHeartbeatAt: null },
    });
    expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith({
      where: {
        commandRequestId: "req_stale_1",
        status: { in: ["RUNNING", "CANCELLING", "APPROVED", "PENDING_APPROVAL"] },
      },
      data: expect.objectContaining({
        status: "FAILED",
        // Written in the platform's language (zh without a request), not as a fixed English sentence.
        stderr: expect.stringContaining("服务重启"),
        exitCode: 255,
        finishedAt: now,
      }),
    });
    // Request CAS must precede target rewrite (cancel race safety).
    const requestOrder = mockPrisma.commandRequest.updateMany.mock.invocationCallOrder[0] as number;
    const targetOrder = mockPrisma.commandTarget.updateMany.mock.invocationCallOrder[0] as number;
    expect(requestOrder).toBeLessThan(targetOrder);
    expect(mockPrisma.executionLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        commandRequestId: "req_stale_1",
        summary: expect.stringContaining("requestsPage.log.lost"),
      }),
    }));
  });

  it("archives stale running command requests from completed target state", async () => {
    process.env.COMMAND_STALE_RUNNING_AFTER_MS = "30000";
    mockPrisma.commandRequest.findMany.mockResolvedValueOnce([
      {
        id: "req_stale_done",
        workerId: "worker-archived-1",
        workerHeartbeatAt: new Date("2026-05-30T07:57:00Z"),
        targets: [{ id: "target_done", status: "COMPLETED" }],
      },
    ]);
    mockPrisma.commandRequest.updateMany.mockResolvedValue({ count: 1 });

    const { recoverStaleRunningCommandRequests } = await import("../service");
    const result = await recoverStaleRunningCommandRequests(new Date("2026-05-30T08:00:00Z"));

    expect(result).toEqual({ recovered: 1 });
    expect(mockPrisma.commandTarget.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.commandRequest.updateMany).toHaveBeenCalledWith({
      where: { id: "req_stale_done", status: "RUNNING", workerId: "worker-archived-1", workerHeartbeatAt: new Date("2026-05-30T07:57:00Z") },
      data: { status: "COMPLETED", workerId: null, workerHeartbeatAt: null },
    });
    expect(mockPrisma.executionLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        commandRequestId: "req_stale_done",
        summary: commandLog("requestsPage.log.archived", { status: "COMPLETED" }),
      }),
    }));
  });

  it("does not recover stale request when operator cancel already won CAS", async () => {
    process.env.COMMAND_STALE_RUNNING_AFTER_MS = "30000";
    process.env.COMMAND_EXECUTION_TIMEOUT_MS = "5000";
    const now = new Date("2026-05-30T08:00:00Z");
    mockPrisma.commandRequest.findMany.mockResolvedValueOnce([
      {
        id: "req_stale_cancel_race",
        workerId: "worker-lost-2",
        workerHeartbeatAt: new Date("2026-05-30T07:38:00Z"),
        targets: [{ id: "target_stale_cancel", status: "RUNNING" }],
      },
    ]);
    // Cancel already set request to CANCELLED — recovery must not claim FAILED
    // and must not stamp targets FAILED before the request CAS (would leave
    // CANCELLED request + FAILED targets if cancel won on the request only).
    mockPrisma.commandRequest.updateMany.mockResolvedValue({ count: 0 });

    const { recoverStaleRunningCommandRequests } = await import("../service");
    const result = await recoverStaleRunningCommandRequests(now);

    expect(result).toEqual({ recovered: 0 });
    expect(mockPrisma.commandRequest.updateMany).toHaveBeenCalledWith({
      where: { id: "req_stale_cancel_race", status: "RUNNING", workerId: "worker-lost-2", workerHeartbeatAt: new Date("2026-05-30T07:38:00Z") },
      data: { status: "FAILED", workerId: null, workerHeartbeatAt: null },
    });
    expect(mockPrisma.commandTarget.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.executionLog.create).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          commandRequestId: "req_stale_cancel_race",
          summary: expect.stringContaining("requestsPage.log.lost"),
        }),
      }),
    );
  });

  it("markCommandExecutionFailed does not rewrite targets when cancel already claimed request", async () => {
    mockPrisma.commandRequest.updateMany.mockResolvedValue({ count: 0 });

    const { markCommandExecutionFailed } = await import("../service-execution");
    await markCommandExecutionFailed("req_mark_fail_cancel_race", new Error("worker boom"));

    expect(mockPrisma.commandRequest.updateMany).toHaveBeenCalledWith({
      where: { id: "req_mark_fail_cancel_race", status: { in: ["RUNNING", "CANCELLING", "APPROVED"] } },
      data: { workerHeartbeatAt: expect.any(Date) },
    });
    expect(mockPrisma.commandTarget.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.executionLog.create).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          commandRequestId: "req_mark_fail_cancel_race",
          summary: expect.stringContaining("background executor"),
        }),
      }),
    );
  });

  it("markCommandExecutionFailed claims request then fails non-terminal targets", async () => {
    mockPrisma.commandRequest.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.commandRequest.findUnique.mockResolvedValueOnce({
      id: "req_mark_fail_ok",
      title: "Boom",
      requesterId: "u_1",
      status: "RUNNING",
      targets: [{ status: "FAILED" }],
      teamId: "team_a",
    });

    const { markCommandExecutionFailed } = await import("../service-execution");
    await markCommandExecutionFailed("req_mark_fail_ok", new Error("ssh dispatch exploded"));

    expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith({
      where: {
        commandRequestId: "req_mark_fail_ok",
        status: { in: ["RUNNING", "CANCELLING", "APPROVED", "PENDING_APPROVAL"] },
      },
      data: expect.objectContaining({
        status: "FAILED",
        stderr: "ssh dispatch exploded",
        exitCode: 255,
      }),
    });
    expect(mockPrisma.executionLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          commandRequestId: "req_mark_fail_ok",
          summary: expect.stringContaining("ssh dispatch exploded"),
        }),
      }),
    );
  });

  it("skips SSH when target is already CANCELLED before spawn", async () => {
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_skip_cancel",
      status: "APPROVED",
      targets: [{ id: "target_skip_cancel" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_skip_cancel",
        server: {
          id: "srv_skip",
          name: "skip-node",
          host: "203.0.113.20",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "rm -rf /" },
      },
    ]);
    // Live preflight says already cancelled — must not spawn ssh.
    mockPrisma.commandTarget.findUnique.mockResolvedValue({
      id: "target_skip_cancel",
      status: "CANCELLED",
      commandRequest: { status: "CANCELLED", approvals: [] },
    });
    // enqueue re-check: still RUNNING so job is scheduled; finalize then sees cancel.
    mockPrisma.commandRequest.findUnique.mockImplementation(async (args: { where?: { id?: string }; include?: unknown }) => ({
      id: args?.where?.id ?? "req_skip_cancel",
      status: "RUNNING",
      title: "Dangerous",
      requesterId: "u_1",
      teamId: null,
      targets: [{ id: "target_skip_cancel", status: "CANCELLED" }],
    }));
    mockPrisma.commandRequest.findUniqueOrThrow.mockResolvedValue({
      id: "req_skip_cancel",
      status: "CANCELLED",
      title: "Dangerous",
      requesterId: "u_1",
      teamId: null,
    });
    mockPrisma.commandRequest.updateMany.mockResolvedValue({ count: 1 });

    await createCommandRequest({
      title: "Dangerous",
      command: "rm -rf /",
      requesterId: "u_1",
      submissionMode: "user",
      serverIds: ["srv_skip"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });
    await Promise.allSettled([...pendingExecutions]);

    expect(spawnMock).not.toHaveBeenCalled();
    expect(mockPrisma.executionLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          commandRequestId: "req_skip_cancel",
          serverId: "srv_skip",
          summary: expect.stringContaining("requestsPage.log.terminal"),
        }),
      }),
    );
  }, 15_000);

  it("lists every open request beside the newest history, so an old pending approval is not pushed out of the list", async () => {
    // The newest 100 requests of any status were the whole list: a scheduled task that needs approval fills that in
    // a day, and the older requests still waiting vanished from the page, the pending count and the batch tools.
    const row = (id: string, status: string, iso: string) => ({
      id, status, title: id, command: "uptime", reason: null, initiatedByType: "USER", requesterId: "u_1",
      createdAt: new Date(iso), updatedAt: new Date(iso), requester: { id: "u_1", username: "alice", displayName: null },
      approvals: [], targets: [], executionLogs: [], _count: { targets: 0 },
    });
    const oldPending = row("old-pending", "PENDING_APPROVAL", "2026-10-01T00:00:00Z");
    const newestDone = {
      ...row("newest-done", "COMPLETED", "2026-10-28T00:00:00Z"), teamId: "prior",
      targets: [{ id: "moved-target", status: "COMPLETED", executionChannel: "SSH", server: { id: "srv-moved", teamId: "next", name: "new owner", host: "example.invalid", port: 22 } }],
      executionLogs: [
        { id: "log-moved", serverId: "srv-moved", summary: "moved server details", createdAt: new Date("2026-10-28T00:01:00Z") },
        { id: "log-done", serverId: null, summary: "Request completed", createdAt: new Date("2026-10-28T00:00:00Z") },
      ],
    };
    mockPrisma.commandTarget.findMany.mockResolvedValueOnce([]);
    mockPrisma.commandRequest.findMany.mockReset();
    mockPrisma.commandRequest.findMany
      .mockResolvedValueOnce([oldPending, row("also-open", "RUNNING", "2026-10-27T00:00:00Z")])
      .mockResolvedValueOnce([newestDone, row("also-open", "RUNNING", "2026-10-27T00:00:00Z")]);

    const listed = await listCommandRequests();

    expect(listed.map((request) => request.id)).toEqual(["newest-done", "also-open", "old-pending"]);
    expect(listed[0]?.targetCount).toBe(1);
    expect(mockPrisma.commandRequest.findMany.mock.calls[0]![0].include).not.toHaveProperty("_count");
    expect(listed[0]?.targets[0]).toMatchObject({ id: "moved-target", server: null, executionChannel: "SSH" });
    expect(listed[0]?.targetSummary).toEqual(["moved-target · COMPLETED"]);
    expect(listed[0]?.executionLogs.map(log => log.summary)).toEqual(["Request completed"]);
    const openQuery = mockPrisma.commandRequest.findMany.mock.calls[0]![0];
    expect(JSON.stringify(openQuery.where)).toContain("PENDING_APPROVAL");
    expect(openQuery.take).toBeGreaterThan(100);
    expect(mockPrisma.commandRequest.findMany.mock.calls[1]![0].take).toBe(100);
  });

  it("does not fall back to demo command data when database is unavailable", async () => {
    const dbError = new Error("Can't reach database server");
    mockPrisma.commandRequest.findMany.mockRejectedValue(dbError);

    await expect(listCommandRequests()).rejects.toThrow("Can't reach database server");
  });

  it("rejects self-review when requester is the same as approver without team:manage", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce({
      id: "req_self",
      status: "PENDING_APPROVAL",
      requesterId: "u_1",
      title: "Self",
      teamId: "team_a",
    });
    await expect(
      reviewCommandRequest(
        {
          commandRequestId: "req_self",
          approverId: "u_1",
          approved: true,
          comment: "me",
        },
        { userId: "u_1", roles: ["operator"] as any, currentTeamId: "team_a" },
      ),
    ).rejects.toThrow(/自己|own command request/i);
    expect(mockPrisma.commandApproval.create).not.toHaveBeenCalled();
  });

  it("allows self-review for team:manage operators", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce({
      id: "req_admin_self",
      status: "PENDING_APPROVAL",
      requesterId: "admin_1",
      title: "Admin self",
      teamId: null,
    });
    mockPrisma.commandRequest.updateMany.mockResolvedValueOnce({ count: 1 });
    mockPrisma.commandRequest.findUniqueOrThrow.mockResolvedValueOnce({
      id: "req_admin_self",
      status: "APPROVED",
    });
    // enqueue path may call more mocks; skip full execution by mocking enqueue via findUnique
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_admin_self", targets: [] });
    await reviewCommandRequest(
      {
        commandRequestId: "req_admin_self",
        approverId: "admin_1",
        approved: true,
        comment: "solo ops",
      },
      { userId: "admin_1", roles: ["admin"] as any, currentTeamId: null },
    );
    expect(mockPrisma.commandApproval.create).toHaveBeenCalled();
  });

  it("rejects cancel by non-requester without approve permission", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce({
      id: "req_c",
      status: "PENDING_APPROVAL",
      requesterId: "u_owner",
      targets: [{ id: "t1", status: "PENDING_APPROVAL" }],
    });
    await expect(
      cancelCommandRequest({
        commandRequestId: "req_c",
        actorId: "u_other",
        session: { userId: "u_other", roles: ["viewer"] as any, currentTeamId: "team_a" },
      }),
    ).rejects.toThrow(/只能取消|only cancel/i);
    expect(mockPrisma.commandRequest.updateMany).not.toHaveBeenCalled();
  });

});
