// @vitest-environment node
import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueTickIfIdle, hasActiveJob } from "../active-job";

const io = vi.hoisted(() => ({
  findFirst: vi.fn(), tryLock: vi.fn(), waitForLock: vi.fn(), release: vi.fn(), enqueueJob: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: { job: { findFirst: io.findFirst } } }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  tryAcquireAdvisoryLock: io.tryLock, acquireAdvisoryLock: io.waitForLock,
}));
vi.mock("../service", () => ({ enqueueJob: io.enqueueJob }));

const tick = { type: "example.tick", title: "Example", priority: -5, maxAttempts: 3, lockNamespace: "example-enqueue" };

describe("durable tick admission", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    io.tryLock.mockResolvedValue(io.release);
    io.waitForLock.mockResolvedValue(io.release);
    io.findFirst.mockResolvedValue(null);
  });

  it("checks pending and running jobs on the transaction holding the lock", async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: "active" });
    const tx = { job: { findFirst } } as unknown as Prisma.TransactionClient;
    await expect(hasActiveJob(tick.type, tx)).resolves.toBe(true);
    expect(findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { type: tick.type, status: { in: ["PENDING", "RUNNING"] } },
      select: { id: true },
    });
    expect(io.findFirst).not.toHaveBeenCalled();
  });

  it("skips the query when another scheduler holds a non-blocking lock", async () => {
    io.tryLock.mockResolvedValue(null);
    await expect(enqueueTickIfIdle(tick, "startup")).resolves.toBe(false);
    expect(io.tryLock).toHaveBeenCalledWith(tick.lockNamespace, "global");
    expect(io.findFirst).not.toHaveBeenCalled();
    expect(io.enqueueJob).not.toHaveBeenCalled();
  });

  it("holds the blocking lock until a pending insert finishes, even when it rejects", async () => {
    const insert = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    io.enqueueJob.mockImplementation(() => {
      started.resolve();
      return insert.promise;
    });
    const admission = enqueueTickIfIdle({ ...tick, waitForLock: true }, "interval");
    await started.promise;
    expect(io.waitForLock).toHaveBeenCalledWith(tick.lockNamespace, "global");
    expect(io.release).not.toHaveBeenCalled();
    insert.reject(new Error("insert failed"));
    await expect(admission).rejects.toThrow("insert failed");
    expect(io.release).toHaveBeenCalledOnce();
  });
});
