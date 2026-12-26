import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import {
  setupCommandService,
  type MockChildProcess,
  mockPrisma,
  pendingExecutions,
  spawnMock,
  sshCredentials,
} from "./service-fixture";
import { createCommandRequest, cancelCommandRequest } from "../service";

describe("command cancellation and competing target completion", () => {
  setupCommandService();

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

  it("skips SSH when target is already CANCELLED before spawn", async () => {
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_skip_cancel",
      title: "Dangerous",
      command: "rm -rf /",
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
});
