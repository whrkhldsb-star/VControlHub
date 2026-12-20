// @vitest-environment node
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { startWorkerLifecycle, stopWorkerLifecycle } from "@/lib/composition/worker-startup";
import { prisma } from "@/lib/db";
import { resumeJobClaims } from "@/lib/job/drain";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { execRemoteCommand } from "@/lib/ssh/client";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { runSyncLegs } from "../runtime-legs";
import { reclaimStaleRunningSyncJobs } from "../service-runtime";
import { runSyncScheduleWorkerOnce, stopSyncScheduleWorkerForTests } from "../sync-schedule-worker";

// Run one controlled schedule tick with the real process drain and no other workers.
vi.mock("@/lib/composition/worker-registry", () => ({
  startAllWorkers: async () => ({ started: [], failed: [] }),
  stopAllWorkers: () => stopSyncScheduleWorkerForTests(),
}));
vi.mock("@/lib/command/execution-worker", () => ({ drainCommandExecutionWorker: async () => {} }));
vi.mock("@/lib/workers/runtime-heartbeat", () => ({
  startWorkerRuntimeHeartbeat: async () => {}, stopWorkerRuntimeHeartbeat: async () => {},
}));
vi.mock("../runtime-legs", () => ({ runSyncLegs: vi.fn() }));
vi.mock("@/lib/ssh/client", () => ({
  buildSshParamsFromServer: vi.fn(async (server: { host: string }) => ({ host: server.host })),
  execRemoteCommand: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
}));

it.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")(
  "a timed-out scheduled transfer loses its lease and remains recoverable without a manual cancel",
  async () => {
    assertDisposableTestDatabase();
    const id = randomUUID();
    const servers = [id + "a", id + "b"] as const;
    const entered = Promise.withResolvers<Parameters<typeof runSyncLegs>[0]>();
    const transfer = Promise.withResolvers<void>();
    vi.mocked(runSyncLegs).mockImplementationOnce(async input => {
      entered.resolve(input);
      await transfer.promise;
      throw input.signal.reason;
    });
    await prisma.server.createMany({ data: servers.map(name => ({
      id: name, name, host: name + ".invalid", hostKeySha256: "fixture-pin", username: "fixture", tags: [],
    })) });
    let tick: Promise<number> | undefined;
    try {
      const job = await prisma.syncJob.create({ data: {
        name: id, sourceServerId: servers[0], targetServerId: servers[1],
        sourcePath: "/fixture", targetPath: "/fixture", schedule: "every:15m",
      } });
      const readJob = () => prisma.syncJob.findUniqueOrThrow({ where: { id: job.id } });
      vi.stubEnv("VITEST", undefined);
      vi.stubEnv("NODE_ENV", "development");
      await startWorkerLifecycle(new AbortController().signal);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"], shouldClearNativeTimers: true });
      tick = runSyncScheduleWorkerOnce();
      const run = await Promise.race([entered.promise, tick.then(() => { throw new Error("Transfer never started"); })]);
      const { activeRunId, updatedAt } = await readJob();
      expect(activeRunId?.split("~")[0]).toBe(run.runId);

      const stopping = stopWorkerLifecycle();
      await vi.advanceTimersByTimeAsync(7_999);
      expect(run.signal.aborted).toBe(false);
      expect(run.cancelSignal.aborted).toBe(false);
      expect(await readJob()).toMatchObject({ status: "RUNNING", activeRunId, cancelRequestedAt: null });
      await vi.advanceTimersByTimeAsync(1);
      await stopping;
      expect(run.signal.reason).toBeInstanceOf(LeaseLostError);
      expect(run.cancelSignal.aborted).toBe(false);
      expect(await readJob()).toMatchObject({ status: "RUNNING", activeRunId, cancelRequestedAt: null });

      resumeJobClaims();
      const cutoff = updatedAt.getTime() + 30 * 60_000;
      expect(await reclaimStaleRunningSyncJobs({ now: new Date(cutoff) })).not.toContain(job.id);
      expect(await reclaimStaleRunningSyncJobs({ now: new Date(cutoff + 1) })).toContain(job.id);
      expect(execRemoteCommand).toHaveBeenCalledTimes(2);
      transfer.resolve();
      await tick;
      expect(await readJob()).toMatchObject({
        status: "ERROR", activeRunId: null, cancelRequestedAt: null, lastSyncResult: expect.stringContaining("interrupted sync"),
      });
      expect(await prisma.syncLog.findUniqueOrThrow({ where: { id: activeRunId! } })).toMatchObject({
        status: "FAILED", completedAt: expect.any(Date),
      });
    } finally {
      transfer.resolve();
      await Promise.allSettled([tick]);
      await stopWorkerLifecycle();
      resumeJobClaims();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await prisma.server.deleteMany({ where: { id: { in: [...servers] } } });
    }
  },
);
