import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { JobStatus, Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  scheduledTaskFindManyMock,
  scheduledTaskUpdateManyMock,
  scheduledTaskUpdateMock,
  jobFindFirstMock,
  tryAcquireAdvisoryLockMock,
  releaseAdvisoryLockMock,
  enqueueJobMock,
  claimNextJobMock,
  completeJobMock,
  failJobMock,
  heartbeatJobMock,
  createCommandRequestMock,
  reconcileScheduledTaskRunsMock,
  recordTaskDispatchMock,
  recordTaskRunMock,
  assertScheduledTaskOperatingSystemMock,
  assertRequesterMayExecuteCommandMock,
  ownerSessionMock, serverCountMock,
  infoMock,
  warnMock,
  errorMock,
  findInFlightScheduledRunMock,
  supersedePendingScheduledRequestsMock,
} = vi.hoisted(() => ({
  // One open approval per schedule: no run in flight and nothing to supersede unless a test says so.
  findInFlightScheduledRunMock: vi.fn(),
  supersedePendingScheduledRequestsMock: vi.fn(),
  scheduledTaskFindManyMock: vi.fn(),
  scheduledTaskUpdateManyMock: vi.fn(),
  scheduledTaskUpdateMock: vi.fn(),
  jobFindFirstMock: vi.fn(),
  tryAcquireAdvisoryLockMock: vi.fn(),
  releaseAdvisoryLockMock: vi.fn(),
  enqueueJobMock: vi.fn(),
  claimNextJobMock: vi.fn(),
  completeJobMock: vi.fn(),
  failJobMock: vi.fn(),
  heartbeatJobMock: vi.fn(),
  createCommandRequestMock: vi.fn(),
  reconcileScheduledTaskRunsMock: vi.fn(),
  recordTaskDispatchMock: vi.fn(),
  recordTaskRunMock: vi.fn(),
  assertScheduledTaskOperatingSystemMock: vi.fn(),
  assertRequesterMayExecuteCommandMock: vi.fn(),
  ownerSessionMock: vi.fn(), serverCountMock: vi.fn(),
  infoMock: vi.fn(),
  warnMock: vi.fn(),
  errorMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    server: { count: serverCountMock },
    scheduledTask: {
      findMany: scheduledTaskFindManyMock,
      updateMany: scheduledTaskUpdateManyMock,
      update: scheduledTaskUpdateMock,
    },
    job: {
      findFirst: jobFindFirstMock,
    },
  },
}));

vi.mock("@/lib/concurrency/advisory-lock", () => ({
  tryAcquireAdvisoryLock: tryAcquireAdvisoryLockMock,
}));

vi.mock("@/lib/command/service", () => ({
  createCommandRequest: createCommandRequestMock,
}));

vi.mock("@/lib/auth/command-execution-authz", () => ({
  assertRequesterMayExecuteCommand: assertRequesterMayExecuteCommandMock,
}));
vi.mock("@/lib/auth/owner-session", () => ({ loadJobOwnerSession: ownerSessionMock }));

vi.mock("./service", () => ({
  reconcileScheduledTaskRuns: reconcileScheduledTaskRunsMock,
  recordTaskDispatch: recordTaskDispatchMock,
  recordTaskRun: recordTaskRunMock,
  assertScheduledTaskOperatingSystem: assertScheduledTaskOperatingSystemMock,
}));

vi.mock("./supersede", () => ({
  findInFlightScheduledRun: findInFlightScheduledRunMock,
  supersedePendingScheduledRequests: supersedePendingScheduledRequestsMock,
}));

vi.mock("@/lib/job/service", () => ({
  enqueueJob: enqueueJobMock,
  claimNextJob: claimNextJobMock,
  completeJob: completeJobMock,
  failJob: failJobMock,
  heartbeatJob: heartbeatJobMock,
  pruneCompletedJobsByType: vi.fn(async () => ({ count: 0 })),
}));

vi.mock("@/lib/logging", () => ({
  createLogger: () => ({
    info: infoMock,
    warn: warnMock,
    error: errorMock,
  }),
}));

import { dispatchDueScheduledTasks, startScheduledTaskWorker, stopScheduledTaskWorkerForTests } from "./worker";

function makeTask(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "task-1",
    name: "Backup",
    command: "echo hi",
    reason: null,
    serverIds: ["srv-1"],
    createdById: "user-1",
    // New-B (2026-06-15): the dispatch CAS now pins the original
    // nextRunAt on its updateMany `where` clause, so every fixture that
    // dispatches must carry it.
    nextRunAt: new Date("2026-01-01T00:00:00Z"),
    approvalRequired: true,
    updatedAt: new Date("2025-12-31T00:00:00Z"),
    ...overrides,
  };
}

function makeJob(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "job-1", attempts: 1,
    type: "scheduled-task.tick",
    payload: { reason: "test", requestedAt: new Date().toISOString() } as Prisma.JsonValue,
    ...overrides,
  };
}

describe("scheduled-task durable job worker", () => {
  it("S1-P1-9: skips an occurrence while the schedule's previous run is approved or still running", async () => {
    const task = makeTask();
    scheduledTaskFindManyMock.mockResolvedValueOnce([task]);
    findInFlightScheduledRunMock.mockResolvedValueOnce({ commandRequestId: "cmd-running" });
    await expect(dispatchDueScheduledTasks("test")).resolves.toEqual({ dispatched: 0 });
    // No second copy next to the one in flight: the occurrence is recorded as skipped and the schedule moves on.
    expect(findInFlightScheduledRunMock).toHaveBeenCalledWith("task-1");
    expect(recordTaskRunMock).toHaveBeenCalledWith("task-1", expect.stringContaining("cmd-running"), "skipped", expect.anything());
    expect(scheduledTaskUpdateManyMock).not.toHaveBeenCalled();
    expect(createCommandRequestMock).not.toHaveBeenCalled();
  });

  it("S1-P1-9: a new occurrence expires the unapproved older request in its own transaction, without notifying again", async () => {
    scheduledTaskFindManyMock.mockResolvedValueOnce([makeTask()]);
    supersedePendingScheduledRequestsMock.mockResolvedValueOnce(["cmd-old"]);
    const tx = { marker: "creating transaction" };
    let quietBefore: boolean | undefined;
    let quietAfter: boolean | undefined;
    createCommandRequestMock.mockImplementationOnce(async (_input, _session, _source, record, options) => {
      quietBefore = options.skipPendingNotification();
      await record(tx, "cmd-new");
      quietAfter = options.skipPendingNotification();
      return { id: "cmd-new" };
    });
    await expect(dispatchDueScheduledTasks("test")).resolves.toEqual({ dispatched: 1 });
    // In the transaction that creates the new request, after it is linked to its task: at most one stays open.
    expect(supersedePendingScheduledRequestsMock).toHaveBeenCalledWith(tx, "task-1", "cmd-new");
    expect(recordTaskDispatchMock.mock.invocationCallOrder[0]).toBeLessThan(supersedePendingScheduledRequestsMock.mock.invocationCallOrder[0]!);
    // The approvers heard about the request this one replaces; the first occurrence still notifies.
    expect(quietBefore).toBe(false);
    expect(quietAfter).toBe(true);
  });

  it("skips an occurrence when any of its targets lost the creator's connect grant", async () => {
    const task = makeTask({ teamId: "team", serverIds: ["srv-1", "srv-2"] });
    scheduledTaskFindManyMock.mockResolvedValueOnce([task]);
    ownerSessionMock.mockResolvedValue({ userId: "user-1", roles: ["operator"], currentTeamId: "team" });
    serverCountMock.mockResolvedValueOnce(1);
    await dispatchDueScheduledTasks("test");
    expect(serverCountMock).toHaveBeenCalledOnce();
    expect(recordTaskRunMock).toHaveBeenCalledWith(task.id, expect.any(String), "failed", expect.anything());
    expect(createCommandRequestMock).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-01-01T00:00:30Z") });
    vi.clearAllMocks();
    scheduledTaskFindManyMock.mockResolvedValue([]);
    scheduledTaskUpdateManyMock.mockResolvedValue({ count: 1 });
    scheduledTaskUpdateMock.mockResolvedValue({ id: "task-1" });
    jobFindFirstMock.mockResolvedValue(null);
    enqueueJobMock.mockResolvedValue({ id: "job-enqueued" });
    claimNextJobMock.mockResolvedValue(null);
    completeJobMock.mockResolvedValue({ count: 1 });
    failJobMock.mockResolvedValue({ count: 1 });
    heartbeatJobMock.mockResolvedValue({ count: 1 });
    createCommandRequestMock.mockResolvedValue({ id: "cmd-1" });
    findInFlightScheduledRunMock.mockResolvedValue(null);
    supersedePendingScheduledRequestsMock.mockResolvedValue([]);
    reconcileScheduledTaskRunsMock.mockResolvedValue({ inspected: 0, reconciled: 0 });
    recordTaskDispatchMock.mockResolvedValue(undefined);
    recordTaskRunMock.mockResolvedValue(undefined);
    assertScheduledTaskOperatingSystemMock.mockResolvedValue(undefined);
    assertRequesterMayExecuteCommandMock.mockResolvedValue({ ok: true });
    tryAcquireAdvisoryLockMock.mockResolvedValue(releaseAdvisoryLockMock);
    releaseAdvisoryLockMock.mockResolvedValue(undefined);
    stopScheduledTaskWorkerForTests();
  });

  afterEach(() => {
    stopScheduledTaskWorkerForTests();
    vi.useRealTimers();
  });

  it("starts once (idempotent) and ticks on startup and interval", async () => {
    claimNextJobMock.mockResolvedValue(makeJob());

    await startScheduledTaskWorker();
    await startScheduledTaskWorker();
    await vi.runOnlyPendingTimersAsync();
    await Promise.resolve();

    expect(infoMock).toHaveBeenCalledTimes(1);
    expect(claimNextJobMock).toHaveBeenCalledTimes(2);

    // One more interval tick
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.resolve();
    expect(claimNextJobMock.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("stops before claiming another occurrence after the tick loses its lease", async () => {
    const lease = new AbortController();
    scheduledTaskFindManyMock.mockResolvedValueOnce([makeTask(), makeTask({ id: "second" })]);
    recordTaskDispatchMock.mockImplementationOnce(async () => lease.abort(new Error("lease lost")));

    await expect(dispatchDueScheduledTasks("test", lease.signal)).rejects.toThrow("lease lost");
    expect(createCommandRequestMock).toHaveBeenCalledTimes(1);
    expect(scheduledTaskUpdateManyMock).toHaveBeenCalledTimes(1);
    expect(recordTaskRunMock).not.toHaveBeenCalled();
  });

  it("claims via the jobs table and completes with the dispatched count", async () => {
    claimNextJobMock.mockResolvedValueOnce(makeJob());
    scheduledTaskFindManyMock.mockResolvedValueOnce([makeTask({ reason: "Nightly backup" })]);

    await startScheduledTaskWorker();
    await vi.runOnlyPendingTimersAsync();
    await Promise.resolve();
    await Promise.resolve();

    expect(claimNextJobMock).toHaveBeenCalledWith(
      expect.objectContaining({
        types: ["scheduled-task.tick"],
      }),
    );
    expect(createCommandRequestMock).toHaveBeenCalledWith({
      title: "Scheduled task: Backup",
      command: "echo hi",
      reason: "Nightly backup",
      submissionMode: "user",
      requesterId: "user-1",
      serverIds: ["srv-1"],
      teamId: undefined,
      approvalRequired: true,
      idempotencyKey: "scheduled-task:task-1:2026-01-01T00:00:00.000Z",
      // The guard locks and re-checks the task inside the request's transaction.
      // And the pending-approval notification is left out when this occurrence replaced an unapproved older one.
    }, undefined, undefined, expect.any(Function), { origin: "SCHEDULED_TASK", scheduledTaskGuard: expect.any(Function), skipPendingNotification: expect.any(Function) });
    expect(recordTaskDispatchMock).toHaveBeenCalledWith("task-1", "cmd-1", false, {
      occurrence: new Date("2026-01-01T00:00:00.000Z"),
      lease: expect.any(Date),
    });
    expect(completeJobMock).toHaveBeenCalledWith(
      "job-1",
      expect.stringContaining(":scheduled-task:"),
    { dispatched: 1, reconciled: 0 },
      1,
    );
  });

  it("skips the enqueue when an active scheduled-task tick job already exists", async () => {
    // Every tick sees an active job, so enqueue should never be called.
    jobFindFirstMock.mockResolvedValue({ id: "existing" });
    claimNextJobMock.mockResolvedValue(makeJob());

    await startScheduledTaskWorker();
    await vi.runOnlyPendingTimersAsync();
    await Promise.resolve();

    expect(jobFindFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          type: "scheduled-task.tick",
          status: { in: [JobStatus.PENDING, JobStatus.RUNNING] },
        }),
      }),
    );
    expect(enqueueJobMock).not.toHaveBeenCalled();
    expect(claimNextJobMock).toHaveBeenCalled();
  });

  it("dispatches nothing when the claim returns no job", async () => {
    claimNextJobMock.mockResolvedValue(null);

    await startScheduledTaskWorker();
    await vi.runOnlyPendingTimersAsync();
    await Promise.resolve();

    expect(scheduledTaskFindManyMock).not.toHaveBeenCalled();
    expect(completeJobMock).not.toHaveBeenCalled();
    expect(failJobMock).not.toHaveBeenCalled();
  });

  it("skips tasks without target servers or creator, advancing nextRunAt", async () => {
    claimNextJobMock.mockResolvedValueOnce(makeJob());
    scheduledTaskFindManyMock.mockResolvedValueOnce([
      makeTask({ id: "no-srv", serverIds: [] }),
      makeTask({ id: "no-creator", createdById: null }),
    ]);

    await startScheduledTaskWorker();
    await vi.runOnlyPendingTimersAsync();
    await Promise.resolve();
    await Promise.resolve();

    expect(createCommandRequestMock).not.toHaveBeenCalled();
    expect(recordTaskRunMock).toHaveBeenCalledWith(
      "no-srv",
      encodeStructuredMessage({ code: "backend.scheduled-task.skippedMissingTargetOrCreator" }),
      "failed", expect.objectContaining({ claimedOccurrenceAt: null }),
    );
    expect(recordTaskRunMock).toHaveBeenCalledWith(
      "no-creator",
      encodeStructuredMessage({ code: "backend.scheduled-task.skippedMissingTargetOrCreator" }),
      "failed", expect.objectContaining({ claimedOccurrenceAt: null }),
    );
    expect(completeJobMock).toHaveBeenCalledWith(
      "job-1",
      expect.any(String),
    { dispatched: 0, reconciled: 0 },
      1,
    );
  });

  it("asks for the creator's execute permission only for a task that runs without approval", async () => {
    scheduledTaskFindManyMock.mockResolvedValueOnce([
      makeTask({ id: "needs-approval", approvalRequired: true }),
      makeTask({ id: "unattended", approvalRequired: false }),
    ]);
    claimNextJobMock.mockResolvedValueOnce(makeJob());

    await startScheduledTaskWorker();
    await vi.runOnlyPendingTimersAsync();
    await Promise.resolve();
    await Promise.resolve();

    // The first only files a request for an approver; it runs on that approval. The second runs on the
    // creator's own authority, so the creator must still hold the permission to execute.
    expect(assertRequesterMayExecuteCommandMock).toHaveBeenNthCalledWith(1, "user-1", undefined, "srv-1", { requireExecutePermission: false });
    expect(assertRequesterMayExecuteCommandMock).toHaveBeenNthCalledWith(2, "user-1", undefined, "srv-1", { requireExecutePermission: true });
  });

  it("skips dispatch when the creator is no longer authorized, without claiming the row", async () => {
    claimNextJobMock.mockResolvedValueOnce(makeJob());
    scheduledTaskFindManyMock.mockResolvedValueOnce([makeTask({ id: "revoked" })]);
    assertRequesterMayExecuteCommandMock.mockResolvedValueOnce({
      ok: false,
      reason: encodeStructuredMessage({ code: "backend.stored.requester.inactive" }),
    });

    await startScheduledTaskWorker();
    await vi.runOnlyPendingTimersAsync();
    await Promise.resolve();
    await Promise.resolve();

    expect(createCommandRequestMock).not.toHaveBeenCalled();
    expect(scheduledTaskUpdateManyMock).not.toHaveBeenCalled();
    expect(recordTaskRunMock).toHaveBeenCalledWith(
      "revoked",
      encodeStructuredMessage({ code: "backend.scheduled-task.skippedRequesterNotAuthorized", params: {
        reason: encodeStructuredMessage({ code: "backend.stored.requester.inactive" }),
      } }),
      "failed", expect.objectContaining({ claimedOccurrenceAt: null }),
    );
    expect(completeJobMock).toHaveBeenCalledWith(
      "job-1",
      expect.any(String),
    { dispatched: 0, reconciled: 0 },
      1,
    );
  });

  it("swallows per-task errors, records failure, and still completes the tick job", async () => {
    claimNextJobMock.mockResolvedValueOnce(makeJob());
    scheduledTaskFindManyMock.mockResolvedValueOnce([
      makeTask({ id: "bad" }),
      makeTask({ id: "good" }),
    ]);
    createCommandRequestMock
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue({ id: "cmd-good" });

    await startScheduledTaskWorker();
    await vi.runOnlyPendingTimersAsync();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(recordTaskRunMock).toHaveBeenCalledWith("bad", encodeStructuredMessage({ code: "backend.stored.executionFailed", params: { message: "boom" } }), "failed", expect.objectContaining({ claimedOccurrenceAt: null }));
    expect(recordTaskDispatchMock).toHaveBeenCalledWith("good", "cmd-good", false, expect.objectContaining({ lease: expect.any(Date) }));
    // New-B (2026-06-15): only the `good` task actually went through
    // createCommandRequest; `bad` failed and was caught by the per-task
    // try/catch, so it doesn't count toward `dispatched`.
    expect(completeJobMock).toHaveBeenCalledWith(
      "job-1",
      expect.any(String),
    { dispatched: 1, reconciled: 0 },
      1,
    );
  });

  it("fails the durable job and surfaces the error when the dispatch query itself throws", async () => {
    claimNextJobMock.mockResolvedValueOnce(makeJob());
    scheduledTaskFindManyMock.mockRejectedValueOnce(new Error("db down"));

    await startScheduledTaskWorker();
    await vi.runOnlyPendingTimersAsync();
    await Promise.resolve();
    await Promise.resolve();

    expect(failJobMock).toHaveBeenCalledWith(
      "job-1",
      expect.any(String),
      expect.stringContaining("db down"),
      expect.objectContaining({ retryAfterMs: 60_000 }),
    );
    expect(completeJobMock).not.toHaveBeenCalled();
    expect(errorMock).toHaveBeenCalled();
  });

  // New-B (2026-06-15): the dispatch path now races an updateMany CAS on
  // (id, nextRunAt) so two overlapping workers cannot both call
  // createCommandRequest for the same scheduled task. When the loser
  // observes count === 0 it must skip silently and log, not call
  // createCommandRequest.
  it("skips dispatch when the row-level CAS updateMany returns count 0 (another worker already claimed)", async () => {
    claimNextJobMock.mockResolvedValueOnce(makeJob());
    scheduledTaskFindManyMock.mockResolvedValueOnce([makeTask({ id: "raced" })]);
    scheduledTaskUpdateManyMock.mockResolvedValueOnce({ count: 0 });

    await startScheduledTaskWorker();
    await vi.runOnlyPendingTimersAsync();
    await Promise.resolve();
    await Promise.resolve();

    expect(scheduledTaskUpdateManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "raced",
          updatedAt: new Date("2025-12-31T00:00:00Z"),
          approvalRequired: true,
          status: "ACTIVE",
          nextRunAt: new Date("2026-01-01T00:00:00Z"),
        }),
        data: expect.objectContaining({ nextRunAt: expect.any(Date) }),
      }),
    );
    expect(createCommandRequestMock).not.toHaveBeenCalled();
    expect(recordTaskDispatchMock).not.toHaveBeenCalledWith("raced", expect.any(String));
    expect(infoMock).toHaveBeenCalledWith(
      expect.stringContaining("already claimed by another worker"),
      expect.objectContaining({ taskId: "raced" }),
    );
    // The tick job is still considered complete with dispatched: 0 because
    // the racing worker's claim counts as "not our dispatch".
    expect(completeJobMock).toHaveBeenCalledWith(
      "job-1",
      expect.any(String),
    { dispatched: 0, reconciled: 0 },
      1,
    );
  });

  it("rolls back the CAS claim when createCommandRequest fails so the next tick can retry", async () => {
    claimNextJobMock.mockResolvedValueOnce(makeJob());
    scheduledTaskFindManyMock.mockResolvedValueOnce([makeTask({ id: "claim-rollback" })]);
    // First updateMany is the CAS claim (success). Second is the
    // rollback (also succeeds in the test seam).
    scheduledTaskUpdateManyMock.mockResolvedValueOnce({ count: 1 });
    scheduledTaskUpdateManyMock.mockResolvedValueOnce({ count: 1 });
    createCommandRequestMock.mockRejectedValueOnce(new Error("downstream API 503"));

    await startScheduledTaskWorker();
    await vi.runOnlyPendingTimersAsync();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(createCommandRequestMock).toHaveBeenCalledOnce();
    // The rollback must restore the original nextRunAt so the next tick (or
    // operator retry) can pick the row up again, but only while the row
    // still holds this claim: an edit saved meanwhile is what the user wants.
    const claimWrite = scheduledTaskUpdateManyMock.mock.calls[0]![0];
    expect(scheduledTaskUpdateManyMock).toHaveBeenLastCalledWith({
      where: { id: "claim-rollback", nextRunAt: claimWrite.data.nextRunAt, claimedOccurrenceAt: new Date("2026-01-01T00:00:00Z") },
      data: { nextRunAt: new Date("2026-01-01T00:00:00Z"), claimedOccurrenceAt: null },
    });
    expect(recordTaskRunMock).toHaveBeenCalledWith(
      "claim-rollback",
      encodeStructuredMessage({ code: "backend.stored.executionFailed", params: { message: "downstream API 503" } }),
      "failed", expect.objectContaining({ claimedOccurrenceAt: null }),
    );
    // Tick job still completes — per-task failures don't fail the whole
    // tick. The `dispatched` counter is the number of tasks that actually
    // went through createCommandRequest successfully; failed dispatches
    // are recorded via recordTaskRun("Execution failed: ...") but don't count.
    expect(completeJobMock).toHaveBeenCalledWith(
      "job-1",
      expect.any(String),
    { dispatched: 0, reconciled: 0 },
      1,
    );
  });

  it.each([
    ["database unavailable", { code: "P1001" }],
    ["transaction expired", { code: "P2028" }],
    ["connection limit", { code: "P2037" }],
    ["pool checkout timed out", new Error("timeout exceeded when trying to connect")],
    ["driver serialization failure", { code: "P2010", meta: { code: "40001" } }],
  ] as const)("retries the same ONCE occurrence after %s", async (_reason, error) => {
    const task = makeTask({ id: "db-blip", scheduleType: "ONCE" });
    scheduledTaskFindManyMock.mockResolvedValue([task]);
    createCommandRequestMock.mockRejectedValueOnce(error);

    await expect(dispatchDueScheduledTasks("first")).resolves.toEqual({ dispatched: 0 });
    expect(scheduledTaskUpdateManyMock).toHaveBeenLastCalledWith(expect.objectContaining({
      data: { nextRunAt: task.nextRunAt, claimedOccurrenceAt: null },
    }));
    expect(recordTaskRunMock).not.toHaveBeenCalled();
    await expect(dispatchDueScheduledTasks("retry")).resolves.toEqual({ dispatched: 1 });
    const key = "scheduled-task:db-blip:2026-01-01T00:00:00.000Z";
    expect(createCommandRequestMock.mock.calls.map(([request]) => request.idempotencyKey)).toEqual([key, key]);
    expect(recordTaskDispatchMock).toHaveBeenCalledOnce();
  });

  it("tells transient infrastructure errors from refusals", async () => {
    const { isTransientDispatchError } = await import("./worker");
    const { ForbiddenError } = await import("@/lib/errors");
    expect(isTransientDispatchError(Object.assign(new Error("pool"), { code: "P2024" }))).toBe(true);
    expect(isTransientDispatchError(new Error("connect ECONNREFUSED 127.0.0.1:5432"))).toBe(true);
    expect(isTransientDispatchError(new ForbiddenError("server disabled"))).toBe(false);
    expect(isTransientDispatchError(new Error("downstream API 503"))).toBe(false);
  });

  it("serialises the tick existence check and enqueue with an advisory lock", async () => {
    jobFindFirstMock.mockResolvedValue({ id: "active-forever" });
    claimNextJobMock.mockResolvedValue(makeJob());

    await startScheduledTaskWorker();
    await vi.runOnlyPendingTimersAsync();
    await Promise.resolve();
    await Promise.resolve();

    expect(tryAcquireAdvisoryLockMock).toHaveBeenCalledWith("scheduled-task-enqueue", "global");
    expect(releaseAdvisoryLockMock).toHaveBeenCalled();
    expect(enqueueJobMock).not.toHaveBeenCalled();
  });
});
