// @vitest-environment node
import { expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { poll } from "@/lib/job/poll";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { getWorkerDefinitions } from "../definitions";
import { startWorkerRuntimeHeartbeat, stopWorkerRuntimeHeartbeat } from "../runtime-heartbeat";
import { getWorkerRuntimeHealth } from "../runtime-health";

it.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")(
  "persists poll failures and recovery, restores a missing runtime, and fences a stopped instance",
  async () => {
    assertDisposableTestDatabase();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const timers = vi.spyOn(globalThis, "setInterval");
    const fleet: Parameters<typeof startWorkerRuntimeHeartbeat>[0] = {
      started: ["backup", "command-execution"], failed: [{ id: "ticket-sla", error: "startup failure" }],
    };
    let failing = true;
    const queue = poll({ type: "backup.create", workerId: "test", intervalMs: 1_000 }, async () => {
      if (failing) throw new Error("private database diagnostics");
    });
    try {
      const cutoff = Date.now() - 7 * 24 * 60 * 60_000;
      await prisma.workerRuntime.createMany({ data: [cutoff - 1, cutoff].map(time => ({
        workerId: "backup", instanceId: String(time), label: "Backup", jobType: "backup.create",
        lastHeartbeatAt: new Date(time),
      })) });
      await startWorkerRuntimeHeartbeat(fleet);
      const pulse = timers.mock.calls.find(call => call[1] === 15_000)?.[0];
      if (typeof pulse !== "function") throw new Error("Missing runtime heartbeat timer");
      const runtimes = await prisma.workerRuntime.findMany();
      expect(runtimes).toHaveLength(getWorkerDefinitions().length + 1);
      expect(runtimes.map(row => row.instanceId)).toContain(String(cutoff));
      const first = runtimes.find(row => row.workerId === "command-execution")!;
      const where = { instanceId: first.instanceId, workerId: "backup" };
      const backup = () => prisma.workerRuntime.findFirstOrThrow({ where });

      await queue.startWorker();
      await vi.advanceTimersByTimeAsync(3_000);
      await pulse();
      expect(await backup()).toMatchObject({ status: "FAILED", lastError: "Repeated job poll failures" });
      const snapshot = await getWorkerRuntimeHealth();
      expect(snapshot.find(worker => worker.id === "backup")).toMatchObject({ healthy: false, status: "FAILED" });
      expect(snapshot.find(worker => worker.id === "command-execution")).toMatchObject({ healthy: true });
      expect(snapshot.find(worker => worker.id === "ticket-sla")).toMatchObject({ status: "FAILED", lastError: "startup failure" });

      failing = false;
      await vi.advanceTimersByTimeAsync(4_000);
      await pulse();
      expect(await backup()).toMatchObject({ status: "RUNNING", lastError: null, lastHeartbeatAt: new Date() });
      await prisma.workerRuntime.deleteMany({ where });
      await pulse();
      expect(await backup()).toMatchObject({ startedAt: first.startedAt, status: "RUNNING", lastError: null });
      expect(await prisma.workerRuntime.count({ where: { instanceId: first.instanceId } })).toBe(getWorkerDefinitions().length);

      await stopWorkerRuntimeHeartbeat();
      await startWorkerRuntimeHeartbeat(fleet);
      await pulse();
      expect(await backup()).toMatchObject({ status: "STOPPED" });
      const active = (await getWorkerRuntimeHealth()).find(worker => worker.id === "backup");
      expect(active?.instanceId).not.toBe(first.instanceId);
      expect(active?.healthy).toBe(true);
    } finally {
      queue.stop();
      await stopWorkerRuntimeHeartbeat();
      timers.mockRestore();
      vi.useRealTimers();
    }
  },
);
