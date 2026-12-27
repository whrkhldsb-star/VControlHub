// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resumeJobClaims, stopJobClaims } from "../drain";
import { defineJob } from "../runner";

const io = vi.hoisted(() => ({
  claimNextJob: vi.fn(), heartbeatJob: vi.fn(), completeJob: vi.fn(), pruneCompletedJobsByType: vi.fn(),
}));
vi.mock("../service", () => io);
vi.mock("@/lib/db", () => ({ prisma: {} }));

const queue = {
  type: "example.create",
  types: ["example.create", "example.verify"] as const,
  workerId: "example-worker",
  intervalMs: 1_000,
  leaseMs: 30_000,
  keepLatest: 10,
};

beforeEach(() => {
  vi.resetAllMocks();
  io.heartbeatJob.mockResolvedValue({ count: 1 });
  io.completeJob.mockResolvedValue({ count: 1 });
  io.claimNextJob.mockResolvedValue(null);
});
afterEach(resumeJobClaims);

it("claims once across related types and trims only the completed type", async () => {
  io.claimNextJob.mockResolvedValueOnce({ id: "verify", type: "example.verify", attempts: 3 });
  const worker = defineJob({
    ...queue,
    async run({ job }) { return { result: { type: job.type } }; },
  });

  expect(await worker.runOnce()).toEqual({ type: "example.verify" });
  expect(io.claimNextJob).toHaveBeenCalledExactlyOnceWith({
    workerId: queue.workerId, types: queue.types, leaseMs: queue.leaseMs, canClaim: expect.any(Function),
  });
  expect(io.completeJob).toHaveBeenCalledExactlyOnceWith("verify", queue.workerId, { type: "example.verify" }, 3);
  expect(io.pruneCompletedJobsByType).toHaveBeenCalledExactlyOnceWith({ type: "example.verify", keepLatest: 10 });
});

it("rechecks intake when a same-poll retry finishes waiting", async () => {
  const retry = Promise.withResolvers<boolean>();
  const waiting = Promise.withResolvers<void>();
  const onIdle = vi.fn();
  const worker = defineJob({
    ...queue,
    beforePoll: async () => "new-job",
    retryOnIdle(id) {
      expect(id).toBe("new-job");
      waiting.resolve();
      return retry.promise;
    },
    onIdle,
    async run() { return { result: {} }; },
  });
  const run = worker.runNext();
  await waiting.promise;
  stopJobClaims();
  retry.resolve(true);
  expect(await run).toBe(false);
  expect(io.claimNextJob).toHaveBeenCalledOnce();
  expect(onIdle).not.toHaveBeenCalled();
});
