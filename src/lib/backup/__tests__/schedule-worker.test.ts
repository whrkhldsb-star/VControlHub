// @vitest-environment node
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { beforeEach, expect, it, vi } from "vitest";
import { runBackupScheduleTickJobWorkerOnce } from "../schedule-worker";

const io = vi.hoisted(() => ({
  lock: vi.fn(), release: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), dispatch: vi.fn(),
  enqueueJob: vi.fn(), claimNextJob: vi.fn(), heartbeatJob: vi.fn(), completeJob: vi.fn(),
  failJob: vi.fn(), pruneCompletedJobsByType: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  prisma: { job: { findFirst: io.findFirst }, backupSchedule: { findMany: io.findMany } },
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({ tryAcquireAdvisoryLock: io.lock }));
vi.mock("@/lib/job/service", () => io);
vi.mock("@/lib/settings/offsite", () => ({ loadOffsiteConfig: async () => ({ enabled: false }) }));
vi.mock("../schedule-service", () => ({ dispatchDueSchedule: io.dispatch }));

const type = "backup-schedule.tick";
beforeEach(() => {
  vi.resetAllMocks();
  io.lock.mockResolvedValue(io.release);
  io.enqueueJob.mockResolvedValue({ id: "inserted" });
  io.claimNextJob.mockResolvedValue({ id: "tick", type, attempts: 2 });
  io.heartbeatJob.mockResolvedValue({ count: 1 });
  io.completeJob.mockResolvedValue({ count: 1 });
  io.failJob.mockResolvedValue({ count: 1 });
  io.findMany.mockResolvedValue([{ id: "first" }, { id: "second" }]);
  io.dispatch.mockResolvedValue({ jobId: "backup" });
});

it("holds admission through enqueue, then dispatches and prunes under the claimed attempt", async () => {
  io.dispatch.mockResolvedValueOnce(null);
  expect(await runBackupScheduleTickJobWorkerOnce("interval")).toBe(true);
  expect(io.lock).toHaveBeenCalledWith("backup-schedule-enqueue", "global");
  expect(io.findFirst).toHaveBeenNthCalledWith(1, {
    where: { type, status: { in: ["PENDING", "RUNNING"] } }, select: { id: true },
  });
  expect(io.enqueueJob).toHaveBeenNthCalledWith(1, expect.objectContaining({
    type, priority: -5, maxAttempts: 3, payload: { reason: "interval", requestedAt: expect.any(String) },
  }));
  expect(io.release).toHaveBeenCalledAfter(io.enqueueJob);
  expect(io.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
    type: "backup.retention", maxAttempts: 3, payload: { offsiteOnly: true, teamId: null },
  }));
  expect(io.claimNextJob).toHaveBeenCalledAfter(io.release);
  expect(io.dispatch).toHaveBeenCalledWith({ id: "second" }, expect.any(AbortSignal));
  expect(io.completeJob).toHaveBeenCalledWith("tick", expect.any(String), {
    dispatched: 1, observed: 2,
    offsiteRetentionTick: { enqueued: true, jobId: "inserted" },
    offsiteUploadTick: { enqueued: false, skipped: "offsite-disabled" },
  }, 2);
  expect(io.pruneCompletedJobsByType).toHaveBeenCalledExactlyOnceWith({ type, keepLatest: 50 });
});

it("claims an older tick under enqueue contention and retries failed occurrences after one minute", async () => {
  io.lock.mockResolvedValue(null);
  io.findFirst.mockResolvedValue({ id: "already-today" });
  io.dispatch.mockRejectedValueOnce(new Error("rolled back"));
  expect(await runBackupScheduleTickJobWorkerOnce()).toBe(true);
  expect(io.enqueueJob).not.toHaveBeenCalled();
  expect(io.dispatch).toHaveBeenCalledTimes(2);
  expect(io.failJob).toHaveBeenCalledExactlyOnceWith(
    "tick", expect.any(String), encodeStructuredMessage({ code: "backend.stored.backupDispatchFailed", params: { count: 1 } }), { attempts: 2, retryAfterMs: 60_000 },
  );
  expect(io.completeJob).not.toHaveBeenCalled();
  expect(io.pruneCompletedJobsByType).not.toHaveBeenCalled();
});
