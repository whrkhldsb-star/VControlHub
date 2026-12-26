import { describe, expect, it, vi } from "vitest";
import { setupCommandService, mockPrisma, spawnMock, sshCredentials } from "./service-fixture";
import { commandLog } from "../execution-log-messages";
import { recoverQueuedApprovedCommandRequests } from "../service";

describe("command queue recovery and stale execution settlement", () => {
  setupCommandService();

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
});
