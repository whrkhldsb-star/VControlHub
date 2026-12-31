import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  runVpsBackupScheduleTickOnce, startVpsBackupScheduleWorker, stopVpsBackupScheduleForTests,
} from "../vps-backup-schedule-worker";

const io = vi.hoisted(() => ({
  resume: vi.fn(), acquire: vi.fn(), release: vi.fn(), dispatch: vi.fn(), warn: vi.fn(),
  findFirst: vi.fn(), updateMany: vi.fn(), create: vi.fn(),
  heartbeatJob: vi.fn(), completeJob: vi.fn(), failJobTerminal: vi.fn(), pruneCompletedJobsByType: vi.fn(),
}));
vi.mock("@/lib/job/service", () => io);
vi.mock("@/lib/db", () => ({ prisma: { job: io } }));
vi.mock("@/lib/logging", () => ({ createLogger: () => ({ warn: io.warn, error: vi.fn() }) }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({ acquireAdvisoryLock: io.acquire }));
vi.mock("../vps-backup-retention", () => ({ resumeVpsBackupRemovals: io.resume }));
vi.mock("../vps-backup-schedule-service", () => ({ dispatchDueVpsBackupSchedules: io.dispatch }));

const type = "vps-backup-schedule.tick";
beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  io.acquire.mockResolvedValue(io.release);
  io.create.mockImplementation(async ({ data }) => ({ ...data, id: "tick" }));
  io.heartbeatJob.mockResolvedValue({ count: 1 });
  io.completeJob.mockResolvedValue({ count: 1 });
  io.failJobTerminal.mockResolvedValue({ count: 1 });
  io.dispatch.mockResolvedValue(3);
});
afterEach(() => {
  stopVpsBackupScheduleForTests();
  vi.useRealTimers();
});

it("delays the first sweep a full minute and never overlaps an unfinished dispatch", async () => {
  const pending = Promise.withResolvers<number>();
  io.dispatch.mockReturnValue(pending.promise);
  expect(startVpsBackupScheduleWorker()).toBe(startVpsBackupScheduleWorker());
  await vi.advanceTimersByTimeAsync(59_999);
  expect(io.acquire).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_001);
  expect(io.acquire).toHaveBeenCalledOnce();
  expect(io.release).not.toHaveBeenCalled();
  expect(io.heartbeatJob).toHaveBeenCalledTimes(2);
  expect(io.heartbeatJob.mock.calls[1]).toEqual(io.heartbeatJob.mock.calls[0]);
  pending.resolve(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(io.release).toHaveBeenCalledOnce();
  stopVpsBackupScheduleForTests();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(io.acquire).toHaveBeenCalledOnce();
});

it("keeps the advisory lock from the live tick check through fenced settlement and retention", async () => {
  const now = new Date();
  expect(await runVpsBackupScheduleTickOnce()).toBe(3);
  expect(io.acquire).toHaveBeenCalledWith("vps-backup-schedule", "global-tick");
  expect(io.findFirst).toHaveBeenCalledAfter(io.acquire);
  expect(io.updateMany).toHaveBeenCalledWith({
    where: { type, status: "RUNNING", leaseExpiresAt: { lte: now } },
    data: expect.objectContaining({ status: "FAILED", completedAt: now }),
  });
  const { workerId } = io.create.mock.calls[0]![0].data;
  expect(io.create).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining({
    type, workerId, status: "RUNNING", attempts: 1, maxAttempts: 1, startedAt: now,
    workerHeartbeatAt: now, leaseExpiresAt: new Date(now.getTime() + 120_000),
  }) });
  expect(io.heartbeatJob).toHaveBeenCalledWith("tick", workerId, expect.objectContaining({ attempts: 1, leaseMs: 120_000 }));
  expect(io.dispatch).toHaveBeenCalledAfter(io.heartbeatJob);
  expect(io.dispatch).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
  expect(io.resume).toHaveBeenCalledWith(io.dispatch.mock.calls[0]![0]);
  expect(io.completeJob).toHaveBeenCalledExactlyOnceWith("tick", workerId, { dispatched: 3 }, 1);
  expect(io.pruneCompletedJobsByType).toHaveBeenCalledWith({ type, keepLatest: 50 });
  expect(io.pruneCompletedJobsByType).toHaveBeenCalledAfter(io.completeJob);
  expect(io.release).toHaveBeenCalledAfter(io.pruneCompletedJobsByType);
});

it("leaves a live sweep alone", async () => {
  io.findFirst.mockResolvedValue({ id: "active" });
  expect(await runVpsBackupScheduleTickOnce()).toBe(0);
  expect(io.create).not.toHaveBeenCalled();
  expect(io.dispatch).not.toHaveBeenCalled();
  expect(io.release).toHaveBeenCalledOnce();
});

it("treats a zero-row completion as lost ownership and skips retention", async () => {
  io.completeJob.mockResolvedValue({ count: 0 });
  expect(await runVpsBackupScheduleTickOnce()).toBe(0);
  expect(io.warn).toHaveBeenCalledWith("Job attempt lost ownership", expect.objectContaining({ id: "tick", attempts: 1 }));
  expect(io.pruneCompletedJobsByType).not.toHaveBeenCalled();
  expect(io.failJobTerminal).not.toHaveBeenCalled();
  expect(io.release).toHaveBeenCalledOnce();
});

it.each([0, 1])("fences a failed dispatch and reports lost ownership for count %i", async count => {
  io.dispatch.mockRejectedValue(new Error("dispatch unavailable"));
  io.failJobTerminal.mockResolvedValue({ count });
  expect(await runVpsBackupScheduleTickOnce()).toBe(0);
  const { workerId } = io.create.mock.calls[0]![0].data;
  expect(io.failJobTerminal).toHaveBeenCalledExactlyOnceWith("tick", workerId, "dispatch unavailable", { attempts: 1 });
  expect(io.warn).toHaveBeenCalledTimes(count === 0 ? 1 : 0);
  expect(io.completeJob).not.toHaveBeenCalled();
  expect(io.pruneCompletedJobsByType).not.toHaveBeenCalled();
  expect(io.release).toHaveBeenCalledOnce();
});

it("does not settle or prune when a renewal hangs past the lease deadline", async () => {
  const dispatch = Promise.withResolvers<number>();
  const renewal = Promise.withResolvers<{ count: number }>();
  io.dispatch.mockReturnValueOnce(dispatch.promise);
  io.heartbeatJob.mockResolvedValueOnce({ count: 1 }).mockReturnValueOnce(renewal.promise);
  const task = runVpsBackupScheduleTickOnce();
  await vi.advanceTimersByTimeAsync(40_001);
  dispatch.resolve(2);
  await vi.advanceTimersByTimeAsync(80_000);
  expect(await task).toBe(0);
  renewal.resolve({ count: 1 });
  await vi.advanceTimersByTimeAsync(0);
  expect(io.heartbeatJob).toHaveBeenCalledTimes(2);
  expect(io.completeJob).not.toHaveBeenCalled();
  expect(io.failJobTerminal).not.toHaveBeenCalled();
  expect(io.pruneCompletedJobsByType).not.toHaveBeenCalled();
  expect(io.release).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("never turns an ambiguous completion into a failure write", async () => {
  io.completeJob.mockRejectedValue(new Error("response lost"));
  await expect(runVpsBackupScheduleTickOnce()).rejects.toThrow("response lost");
  expect(io.failJobTerminal).not.toHaveBeenCalled();
  expect(io.pruneCompletedJobsByType).not.toHaveBeenCalled();
  expect(io.release).toHaveBeenCalledOnce();
});
