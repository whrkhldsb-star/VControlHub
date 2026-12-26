import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import {
  setupCommandService,
  type MockChildProcess,
  mockPrisma,
  spawnMock,
  sshCredentials,
} from "./service-fixture";
import { commandLog } from "../execution-log-messages";
import { createCommandRequest } from "../service";

describe("asynchronous command dispatch and multi-target execution", () => {
  setupCommandService();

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
});
