// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runBackupJobWorkerOnce } from "@/lib/backup/job-worker";
import { runBackupScheduleTickJobWorkerOnce } from "@/lib/backup/schedule-worker";
import { runCommandExecutionJobWorkerOnce } from "@/lib/command/execution-worker";
import { runCostSnapshotWorkerOnce } from "@/lib/cost/snapshot-worker";
import { runItsmOutboundWorkerOnce } from "@/lib/itsm/outbound-worker";
import { runTicketSlaJobWorkerOnce } from "@/lib/ticket/sla-worker";
import { LeaseLostError } from "../heartbeat-runner";
import { failJobTerminal } from "../service-lifecycle";

const io = vi.hoisted(() => ({
  claimNextJob: vi.fn(), heartbeatJob: vi.fn(), completeJob: vi.fn(), failJob: vi.fn(),
  failJobTerminal: vi.fn(), enqueueJob: vi.fn(), pruneCompletedJobsByType: vi.fn(),
  dispatch: vi.fn(), updateMany: vi.fn(), createEvent: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    $transaction<T>(run: (tx: unknown) => Promise<T>) { return run(this); },
    $queryRaw: async () => [],
    job: {
      updateMany: io.updateMany,
      findUnique: async () => null, findFirst: async () => null, findMany: async () => [],
    },
    costSnapshot: { findFirst: async () => null },
    jobEvent: { create: io.createEvent },
  },
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  lockForTransaction: vi.fn(), tryAcquireAdvisoryLock: async () => null,
}));
vi.mock("@/lib/job/service", () => io);
vi.mock("@/lib/backup/service", () => ({
  getBackupRecord: async () => ({ type: "FULL" }), runExistingBackupRecord: io.dispatch,
}));
vi.mock("@/lib/backup/service-crud", () => ({ canCreatePlatformBackup: io.dispatch }));
vi.mock("@/lib/backup/schedule-service", () => ({ dispatchDueSchedule: io.dispatch }));
vi.mock("@/lib/ticket/sla", () => ({ escalateBreachedTickets: io.dispatch }));
vi.mock("@/lib/itsm/service-outbound", () => ({ deliverQueuedEvent: io.dispatch }));
vi.mock("@/lib/cost/service", () => ({ syncServerMonthlyCosts: io.dispatch }));
vi.mock("@/lib/command/service-execution", () => ({
  executeAndFinalizeCommand: io.dispatch, markCommandExecutionFailed: io.dispatch,
}));

beforeEach(() => {
  vi.resetAllMocks();
  io.createEvent.mockResolvedValue({ id: "event" });
});

describe("terminal job results", () => {
  it("writes the result and FAILED status in the same attempt-fenced update", async () => {
    const result = { commandRequestId: "cmd-1", status: "FAILED" };
    io.updateMany.mockResolvedValue({ count: 1 });
    await failJobTerminal("job", "worker", "terminal failure", { attempts: 2, result });
    expect(io.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: expect.objectContaining({ id: "job", status: "RUNNING", workerId: "worker", attempts: 2 }),
      data: expect.objectContaining({ status: "FAILED", result }),
    });
  });

  it("publishes no failure receipt for a superseded attempt", async () => {
    io.updateMany.mockResolvedValue({ count: 0 });
    const updated = await failJobTerminal("job", "worker", "late", { attempts: 1, result: { stale: true } });
    expect(updated.count).toBe(0);
    expect(io.createEvent).not.toHaveBeenCalled();
  });
});

const workers = [
  { type: "backup.create", run: runBackupJobWorkerOnce, payload: { backupId: "archive" } },
  { type: "backup-schedule.tick", run: runBackupScheduleTickJobWorkerOnce, payload: {} },
  { type: "ticket.sla-escalate", run: runTicketSlaJobWorkerOnce, payload: {} },
  { type: "itsm.outbound", run: runItsmOutboundWorkerOnce, payload: { eventId: "event" } },
  { type: "cost.snapshot", run: runCostSnapshotWorkerOnce, payload: { targetDay: "2020-01-01" } },
  { type: "command.execution", run: runCommandExecutionJobWorkerOnce, payload: { commandRequestId: "request" } },
];

describe.each(workers)("$type claim fencing", ({ type, run, payload }) => {
  it.each(["cancelled", "lost"] as const)("stops before dispatch on a %s lease", async reason => {
    io.claimNextJob.mockResolvedValue({ id: "job", type, payload, attempts: 3, createdAt: new Date() });
    if (reason === "cancelled") io.heartbeatJob.mockResolvedValue({ count: 0 });
    else io.heartbeatJob.mockRejectedValue(new LeaseLostError("job"));

    expect(await run()).toBe(true);
    const workerId = io.claimNextJob.mock.calls[0]![0].workerId;
    expect(io.heartbeatJob).toHaveBeenCalledExactlyOnceWith(
      "job", workerId, expect.objectContaining({ attempts: 3 }),
    );
    expect(io.dispatch).not.toHaveBeenCalled();
    expect(io.completeJob).not.toHaveBeenCalled();
    expect(io.failJob).not.toHaveBeenCalled();
    expect(io.failJobTerminal).not.toHaveBeenCalled();
    expect(io.pruneCompletedJobsByType).not.toHaveBeenCalled();
  });
});
