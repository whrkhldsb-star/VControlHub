import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

const {
  enqueueJobMock,
  claimNextJobMock,
  completeJobMock,
  failJobMock,
  failJobTerminalMock,
  heartbeatJobMock,
  executeAndFinalizeCommandMock,
  markCommandExecutionFailedMock,
  findUniqueCommandRequestMock,
  infoMock,
  warnMock,
  errorMock,
} = vi.hoisted(() => ({
  enqueueJobMock: vi.fn(),
  claimNextJobMock: vi.fn(),
  completeJobMock: vi.fn(),
  failJobMock: vi.fn(),
  failJobTerminalMock: vi.fn(),
  heartbeatJobMock: vi.fn(),
  executeAndFinalizeCommandMock: vi.fn(),
  markCommandExecutionFailedMock: vi.fn(),
  findUniqueCommandRequestMock: vi.fn(),
  infoMock: vi.fn(),
  warnMock: vi.fn(),
  errorMock: vi.fn(),
}));

vi.mock("@/lib/job/service", () => ({
  enqueueJob: enqueueJobMock,
  claimNextJob: claimNextJobMock,
  completeJob: completeJobMock,
  failJob: failJobMock,
  failJobTerminal: failJobTerminalMock,
  heartbeatJob: heartbeatJobMock,
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    $transaction: (work: (tx: unknown) => Promise<unknown>) => work({ commandRequest: { findUnique: findUniqueCommandRequestMock } }),
    commandRequest: {
      findUnique: findUniqueCommandRequestMock,
    },
  },
}));

vi.mock("./service-execution", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./service-execution")>();
  return {
    ...actual,
    executeAndFinalizeCommand: executeAndFinalizeCommandMock,
    markCommandExecutionFailed: markCommandExecutionFailedMock,
  };
});

vi.mock("@/lib/logging", () => ({
  createLogger: () => ({
    info: infoMock,
    warn: warnMock,
    error: errorMock,
  }),
}));

import {
  COMMAND_EXECUTION_JOB_TYPE,
  drainCommandExecutionWorker,
  enqueueCommandExecutionJob,
  parseCommandExecutionJobPayload,
  runCommandExecutionJobWorkerOnce,
  startCommandExecutionWorker,
  stopCommandExecutionWorkerForTests,
} from "./execution-worker";

function makeJob(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "job-cmd-1",
    type: COMMAND_EXECUTION_JOB_TYPE,
    payload: {
      commandRequestId: "req-1",
      executionEpoch: 0,
      summary: "test",
      requestedAt: new Date().toISOString(),
    } as Prisma.JsonValue,
    attempts: 1,
    maxAttempts: 1,
    ...overrides,
  };
}

describe("command execution durable job worker", () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    enqueueJobMock.mockResolvedValue({ id: "job-cmd-enqueued" });
    claimNextJobMock.mockResolvedValue(null);
    completeJobMock.mockResolvedValue({ count: 1 });
    failJobMock.mockResolvedValue({ count: 1 });
    failJobTerminalMock.mockResolvedValue({ count: 1 });
    heartbeatJobMock.mockResolvedValue({ count: 1 });
    findUniqueCommandRequestMock.mockResolvedValue({
      teamId: "team_1",
      requesterId: "user_1",
    });
    executeAndFinalizeCommandMock.mockResolvedValue({
      id: "req-default",
      status: "COMPLETED",
    });
    stopCommandExecutionWorkerForTests();
  });

  describe("enqueueCommandExecutionJob", () => {
    it("enqueues a command.execution job with a normalized payload", async () => {
      const result = await enqueueCommandExecutionJob({
        commandRequestId: "  req-42 ",
        summary: "test summary",
      });

      expect(result).toEqual({ id: "job-cmd-enqueued" });
      expect(enqueueJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: COMMAND_EXECUTION_JOB_TYPE,
          title: "Execute command req-42",
          payload: expect.objectContaining({
            commandRequestId: "req-42",
            summary: "test summary",
            requestedAt: expect.any(String),
          }),
          maxAttempts: 1,
          teamId: "team_1",
          createdBy: "user_1",
        }),
        expect.objectContaining({ commandRequest: { findUnique: findUniqueCommandRequestMock } }),
      );
    expect(findUniqueCommandRequestMock).toHaveBeenCalledWith({
      where: { id: "req-42" },
      select: { teamId: true, requesterId: true, idempotencyKey: true, executionEpoch: true, policyEvidence: true },
    });
    });

    it("rejects empty commandRequestId to surface caller bugs early", async () => {
      await expect(
        enqueueCommandExecutionJob({ commandRequestId: "   ", summary: "x" }),
      ).rejects.toThrow(/commandRequestId/);
      expect(enqueueJobMock).not.toHaveBeenCalled();
    });
  });

  describe("parseCommandExecutionJobPayload", () => {
    it("throws when payload is missing the commandRequestId field", () => {
      expect(() => parseCommandExecutionJobPayload({ foo: "bar" })).toThrow(
        /commandRequestId/,
      );
    });

    it("returns the parsed commandRequestId for a well-formed payload", () => {
      const parsed = parseCommandExecutionJobPayload({
        commandRequestId: "req-1",
        executionEpoch: 2,
        summary: "ok",
      });
      expect(parsed).toEqual({
        commandRequestId: "req-1",
        summary: "ok",
        requestedAt: undefined,
        executionEpoch: 2,
      });
    });

    it("refuses a payload without its execution epoch: the job cannot be fenced against a newer attempt", () => {
      for (const executionEpoch of [undefined, "1", -1, 1.5]) {
        expect(() => parseCommandExecutionJobPayload({ commandRequestId: "req-1", executionEpoch })).toThrow(/executionEpoch/);
      }
    });
  });

  describe("runCommandExecutionJobWorkerOnce", () => {
    it("does not dispatch or finalize a command after its initial lease is lost", async () => {
      claimNextJobMock.mockResolvedValueOnce(makeJob());
      heartbeatJobMock.mockResolvedValueOnce({ count: 0 });
      await runCommandExecutionJobWorkerOnce();
      expect(executeAndFinalizeCommandMock).not.toHaveBeenCalled();
      expect(markCommandExecutionFailedMock).not.toHaveBeenCalled();
      expect(completeJobMock).not.toHaveBeenCalled();
    });

    it("completes the job with the commandRequest terminal status", async () => {
      claimNextJobMock.mockResolvedValueOnce(makeJob());
      executeAndFinalizeCommandMock.mockResolvedValueOnce({
        id: "req-1",
        status: "COMPLETED",
      });

      const result = await runCommandExecutionJobWorkerOnce();

      expect(result).toBe(true);
      expect(claimNextJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          types: [COMMAND_EXECUTION_JOB_TYPE],
          leaseMs: expect.any(Number),
        }),
      );
      expect(heartbeatJobMock).toHaveBeenCalledWith(
        "job-cmd-1",
        expect.stringContaining(":command-execution:"),
        expect.objectContaining({ progress: encodeStructuredMessage({ code: "backend.stored.progress.commandDispatch", params: { id: "req-1" } }) }),
      );
      expect(executeAndFinalizeCommandMock).toHaveBeenCalledWith("req-1", expect.any(AbortSignal), 0);
      expect(completeJobMock).toHaveBeenCalledWith(
        "job-cmd-1",
        expect.stringContaining(":command-execution:"),
        expect.objectContaining({
          commandRequestId: "req-1",
          status: "COMPLETED",
        }),
        1,
      );
      expect(failJobMock).not.toHaveBeenCalled();
    });

    it("fails the job when commandRequest ends FAILED (no false job success)", async () => {
      claimNextJobMock.mockResolvedValueOnce(makeJob());
      executeAndFinalizeCommandMock.mockResolvedValueOnce({
        id: "req-1",
        status: "FAILED",
      });

      const result = await runCommandExecutionJobWorkerOnce();

      expect(result).toBe(true);
      expect(failJobTerminalMock).toHaveBeenCalledWith(
        "job-cmd-1",
        expect.stringContaining(":command-execution:"),
        expect.stringContaining("FAILED"),
        { attempts: 1, result: { commandRequestId: "req-1", status: "FAILED" } },
      );
      expect(completeJobMock).not.toHaveBeenCalled();
    });

    it("skips dispatch entirely when the claim returns no job", async () => {
      claimNextJobMock.mockResolvedValueOnce(null);

      const result = await runCommandExecutionJobWorkerOnce();

      expect(result).toBe(false);
      expect(heartbeatJobMock).not.toHaveBeenCalled();
      expect(executeAndFinalizeCommandMock).not.toHaveBeenCalled();
      expect(completeJobMock).not.toHaveBeenCalled();
      expect(failJobMock).not.toHaveBeenCalled();
    });

    it("marks command failed then fails job when finalize throws", async () => {
      claimNextJobMock.mockResolvedValueOnce(makeJob());
      executeAndFinalizeCommandMock.mockRejectedValueOnce(new Error("prisma down"));
      markCommandExecutionFailedMock.mockResolvedValueOnce(undefined);

      const result = await runCommandExecutionJobWorkerOnce();

      expect(result).toBe(true);
      expect(markCommandExecutionFailedMock).toHaveBeenCalledWith("req-1", expect.any(Error), 0);
      expect(failJobMock).toHaveBeenCalledWith(
        "job-cmd-1",
        expect.stringContaining(":command-execution:"),
        expect.stringContaining("prisma down"),
        { attempts: 1 },
      );
      expect(completeJobMock).not.toHaveBeenCalled();
      expect(errorMock).toHaveBeenCalled();
    });

    it("fails the job when the payload is malformed (cannot recover)", async () => {
      claimNextJobMock.mockResolvedValueOnce(makeJob({ payload: { foo: "bar" } as Prisma.JsonValue }));

      const result = await runCommandExecutionJobWorkerOnce();

      expect(result).toBe(true);
      expect(failJobMock).toHaveBeenCalledWith(
        "job-cmd-1",
        expect.stringContaining(":command-execution:"),
        encodeStructuredMessage({ code: "backend.stored.commandInvalid" }),
        { attempts: 1 },
      );
      expect(executeAndFinalizeCommandMock).not.toHaveBeenCalled();
    });

    it("does not overlap concurrent ticks", async () => {
      let releaseClaim!: (value: unknown) => void;
      claimNextJobMock.mockImplementationOnce(
        () => new Promise((resolve) => { releaseClaim = resolve; }),
      );

      const first = runCommandExecutionJobWorkerOnce();
      const second = await runCommandExecutionJobWorkerOnce();
      expect(second).toBe(false);
      expect(warnMock).toHaveBeenCalledWith(
        "Skipping command execution tick because a previous tick is still running",
      );

      releaseClaim(null);
      await first;
    });
  });

  describe("startCommandExecutionWorker lifecycle", () => {
    it("stops claiming and waits for a command's final database write before closing", async () => {
      let finish!: () => void;
      completeJobMock.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      claimNextJobMock.mockResolvedValueOnce(makeJob());
      const job = runCommandExecutionJobWorkerOnce();
      await vi.waitFor(() => expect(completeJobMock).toHaveBeenCalled());
      let closed = false;
      const drain = drainCommandExecutionWorker().then(drained => { closed = drained; });
      await expect(runCommandExecutionJobWorkerOnce()).resolves.toBe(false);
      expect(claimNextJobMock).toHaveBeenCalledOnce();
      expect(closed).toBe(false);
      finish();
      await Promise.all([job, drain]);
      expect(closed).toBe(true);
      // A drained worker takes no job until it is started again, and the next test may be any of the others.
      await startCommandExecutionWorker();
    });

    it("starts once (idempotent) and logs the workerId", async () => {
      const state = await startCommandExecutionWorker();
      const state2 = await startCommandExecutionWorker();

      expect(state).toBe(state2);
      expect(infoMock).toHaveBeenCalledWith(
        "command execution durable job worker started",
        expect.objectContaining({
          intervalMs: expect.any(Number),
          workerId: expect.stringContaining(":command-execution:"),
        }),
      );

      stopCommandExecutionWorkerForTests();
    });
  });
});
