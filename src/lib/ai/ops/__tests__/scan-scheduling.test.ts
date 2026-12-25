import { describe, expect, it, vi } from "vitest";
import { jobMocks } from "./scan-worker-fixture";
import { millisecondsUntilNextLocalHour, startAiOpsScanWorker, stopAiOpsScanWorkerForTests } from "../scan-worker";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";
import { prisma } from "@/lib/db";

describe("millisecondsUntilNextLocalHour", () => {
  // APP_TIME_ZONE is Asia/Shanghai (UTC+8, no DST) — 02:00 wall clock is
  // 18:00 UTC of the previous day. Build instants in UTC so the expectation
  // holds regardless of the test host's local timezone.
  it("targets the next schedule hour in APP_TIME_ZONE before and after the daily hour", () => {
    // 01:30 Shanghai (17:30 UTC) → 30min until 02:00 Shanghai (18:00 UTC).
    expect(
      millisecondsUntilNextLocalHour(2, new Date("2026-06-16T17:30:00Z")),
    ).toBe(30 * 60 * 1000);
    // 02:30 Shanghai (18:30 UTC) → 23.5h until tomorrow's 02:00 Shanghai.
    expect(
      millisecondsUntilNextLocalHour(2, new Date("2026-06-16T18:30:00Z")),
    ).toBe(23.5 * 60 * 60 * 1000);
  });

  it("is independent of the host's local timezone (uses APP_TIME_ZONE)", () => {
    expect(APP_TIME_ZONE).toBe("Asia/Shanghai");
    // Same instant as above expressed via a different host-local reading:
    // regardless of how the host renders it, the target instant is 18:00 UTC.
    const now = new Date("2026-06-16T17:30:00Z");
    const ms = millisecondsUntilNextLocalHour(2, now);
    expect(new Date(now.getTime() + ms).toISOString()).toBe(
      "2026-06-16T18:00:00.000Z",
    );
  });
});

describe("AI ops scan retry wake", () => {
  it("wakes when a failed scan's retry is due, not at the next daily slot", async () => {
    // A failed scan is queued again for an hour later; the worker only woke
    // at the daily hour, so the retry waited for the next day.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T06:00:00Z"));
    try {
      const aiOpsLogFindFirst = prisma.aiOpsLog.findFirst as ReturnType<typeof vi.fn>;
      aiOpsLogFindFirst.mockReset();
      aiOpsLogFindFirst.mockImplementation(async (args) => args.where.jobId ? null : { id: "log_recent", completedAt: new Date() }); // no startup scan
      const dueAt = new Date(Date.now() + 60 * 60 * 1000);
      jobMocks.findFirst.mockReset();
      jobMocks.findFirst.mockImplementation(async (args: { select?: { availableAt?: boolean } }) => (args?.select?.availableAt ? { availableAt: dueAt } : { id: "job_retry" }));
      jobMocks.claimNextJob.mockReset();
      jobMocks.claimNextJob.mockResolvedValue(null);

      await startAiOpsScanWorker();
      await vi.advanceTimersByTimeAsync(0);
      expect(jobMocks.claimNextJob).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000 + 1_000);
      expect(jobMocks.claimNextJob).toHaveBeenCalled();
      // Another worker already consumed the job. A stale wake only tries to claim.
      expect(jobMocks.enqueueJob).not.toHaveBeenCalled();
    } finally {
      stopAiOpsScanWorkerForTests();
      vi.useRealTimers();
    }
  });
});

describe("AI ops scan requested from the page", () => {
  it("catches a daily deadline crossed during a queue poll and deduplicates the local day across workers", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(prisma.aiOpsLog.findFirst).mockResolvedValue({ id: "recent" } as never);
      jobMocks.claimNextJob.mockResolvedValue(null);
      for (const firstWorker of [true, false]) {
        vi.setSystemTime(new Date("2026-06-16T17:59:40Z"));
        vi.mocked(prisma.setting.findUnique).mockResolvedValueOnce(firstWorker ? null : { value: "2026-06-17" } as never);
        await startAiOpsScanWorker();
        await vi.advanceTimersByTimeAsync(0);
        vi.setSystemTime(new Date("2026-06-16T18:00:05Z"));
        await vi.advanceTimersByTimeAsync(15_000);
        stopAiOpsScanWorkerForTests();
      }
      expect(jobMocks.enqueueJob).toHaveBeenCalledTimes(1);
      expect(jobMocks.enqueueJob.mock.calls[0]?.[0].payload).toMatchObject({ reason: "scheduled", scheduledDay: "2026-06-17" });
    } finally {
      stopAiOpsScanWorkerForTests();
      vi.useRealTimers();
    }
  });

  it("is picked up within the queue poll, not at the next daily slot", async () => {
    // "Scan now" queues a job from the web process. The worker's timer was armed once for the daily
    // hour and looked at the queue only when it was armed, so the scan ran at 02:00 the next day.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T06:00:00Z"));
    try {
      const aiOpsLogFindFirst = prisma.aiOpsLog.findFirst as ReturnType<typeof vi.fn>;
      aiOpsLogFindFirst.mockReset();
      aiOpsLogFindFirst.mockImplementation(async (args) => args.where.jobId ? null : { id: "log_recent", completedAt: new Date() }); // no startup scan
      let queuedAt: Date | null = null;
      jobMocks.findFirst.mockReset();
      jobMocks.findFirst.mockImplementation(async (args: { select?: { availableAt?: boolean } }) =>
        queuedAt ? (args?.select?.availableAt ? { availableAt: queuedAt } : { id: "job_manual" }) : null);
      jobMocks.claimNextJob.mockReset();
      jobMocks.claimNextJob.mockImplementation(async () => {
        if (!queuedAt) return null;
        queuedAt = null;
        return { id: "job_manual", attempts: 1, maxAttempts: 2, payload: { reason: "manual", requestedAt: new Date().toISOString() } };
      });

      await startAiOpsScanWorker();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      // Nothing queued and not the daily hour: looking at the queue starts no scan.
      expect(jobMocks.enqueueJob).not.toHaveBeenCalled();
      expect(jobMocks.claimNextJob).not.toHaveBeenCalled();

      queuedAt = new Date(); // POST /api/ai/ops/scan
      await vi.advanceTimersByTimeAsync(60_000);
      expect(jobMocks.claimNextJob).toHaveBeenCalledTimes(1);
      expect(jobMocks.completeJob).toHaveBeenCalledWith("job_manual", expect.any(String), expect.objectContaining({ reason: "manual" }), 1);
      // The job that ran is the queued one: the poll adds none of its own.
      expect(jobMocks.enqueueJob).not.toHaveBeenCalled();
    } finally {
      stopAiOpsScanWorkerForTests();
      vi.useRealTimers();
    }
  });
});

describe("startAiOpsScanWorker / stopAiOpsScanWorkerForTests", () => {
  it("startAiOpsScanWorker is idempotent — calling twice doesn't double-start", async () => {
    const a = await startAiOpsScanWorker();
    const b = await startAiOpsScanWorker();
    expect(a.started).toBe(true);
    expect(b.started).toBe(true);
    // Same state reference.
    expect(a).toBe(b);
    stopAiOpsScanWorkerForTests();
  });

  it("skips the startup scan when one completed since the last daily slot", async () => {
    // 13:17 in Shanghai, eleven hours after the daily scan: an upgrade used to run another one.
    vi.useFakeTimers({ now: new Date("2026-12-24T05:17:00Z"), toFake: ["Date"] });
    const aiOpsLogFindFirst = prisma.aiOpsLog.findFirst as ReturnType<typeof vi.fn>;
    aiOpsLogFindFirst.mockReset();
    aiOpsLogFindFirst.mockResolvedValueOnce({
      id: "log_recent",
      completedAt: new Date("2026-12-23T18:00:20Z"),
    });
    jobMocks.enqueueJob.mockClear();

    await startAiOpsScanWorker();
    // startAiOpsScanWorker fires the guard chain un-awaited; flush microtasks
    // so the assertions observe the settled outcome.
    await new Promise((resolve) => setTimeout(resolve, 0));
    stopAiOpsScanWorkerForTests();
    vi.useRealTimers();

    expect(aiOpsLogFindFirst).toHaveBeenCalledTimes(1);
    expect(aiOpsLogFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: ["ok", "warning"] },
          completedAt: { gte: new Date("2026-12-23T18:00:00Z") },
        }),
        orderBy: { completedAt: "desc" },
      }),
    );
    // No scan job was enqueued for the startup reason.
    expect(jobMocks.enqueueJob).not.toHaveBeenCalled();
  });

  it("runs the startup scan when none has succeeded since the last daily slot", async () => {
    const aiOpsLogFindFirst = prisma.aiOpsLog.findFirst as ReturnType<typeof vi.fn>;
    aiOpsLogFindFirst.mockReset();
    aiOpsLogFindFirst.mockResolvedValueOnce(null);
    jobMocks.enqueueJob.mockClear();

    await startAiOpsScanWorker();
    await new Promise((resolve) => setTimeout(resolve, 0));
    stopAiOpsScanWorkerForTests();

    expect(jobMocks.enqueueJob).toHaveBeenCalledTimes(1);
    const payload = jobMocks.enqueueJob.mock.calls[0]?.[0] as {
      payload?: { reason?: string };
    };
    expect(payload?.payload?.reason).toBe("startup");
  });
});
