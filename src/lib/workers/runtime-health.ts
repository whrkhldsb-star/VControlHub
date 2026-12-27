import { prisma } from "@/lib/db";
import { getWorkerDefinitions, type WorkerId } from "./definitions";

export const WORKER_HEARTBEAT_STALE_MS = 60_000;

export type WorkerRuntimeHealth = {
  id: WorkerId;
  label: string;
  jobType: string;
  instances?: Array<{ instanceId: string; status: string; lastHeartbeatAt: string }>;
  started: boolean;
  healthy: boolean;
  status: "RUNNING" | "FAILED" | "STOPPED" | "STALE" | "MISSING";
  instanceId: string | null;
  startedAt: string | null;
  lastHeartbeatAt: string | null;
  lastError: string | null;
};

export async function getWorkerRuntimeHealth(now = new Date()): Promise<WorkerRuntimeHealth[]> {
  const definitions = getWorkerDefinitions();
  const nowMs = now.getTime();
  const fresh = (row: { lastHeartbeatAt: Date }) =>
    Math.abs(row.lastHeartbeatAt.getTime() - nowMs) <= WORKER_HEARTBEAT_STALE_MS;
  const rows = await prisma.workerRuntime.findMany({
    where: { workerId: { in: definitions.map(definition => definition.id) } },
    orderBy: [{ lastHeartbeatAt: "desc" }, { instanceId: "asc" }],
    select: { workerId: true, instanceId: true, status: true, startedAt: true, lastHeartbeatAt: true, lastError: true },
  });
  const byWorker = Map.groupBy(rows, row => row.workerId);
  return definitions.map((definition) => {
    const members = byWorker.get(definition.id) ?? [];
    const instances = members.map(row => ({ instanceId: row.instanceId, status: row.status, lastHeartbeatAt: row.lastHeartbeatAt.toISOString() }));
    // An instance whose clock jumped ahead sorts first even after it stopped reporting.
    const runtime = members.find(row => row.status === "RUNNING" && fresh(row)) ?? members.find(fresh) ?? members[0];
    if (!runtime) {
      return {
        ...definition,
        started: false,
        healthy: false,
        status: "MISSING" as const,
        instanceId: null,
        startedAt: null,
        lastHeartbeatAt: null,
        lastError: null,
      };
    }

    const status = fresh(runtime) ? runtime.status : "STALE";
    const healthy = status === "RUNNING";
    return {
      ...definition,
      instances, started: healthy,
      healthy,
      status,
      instanceId: runtime.instanceId,
      startedAt: runtime.startedAt.toISOString(),
      lastHeartbeatAt: runtime.lastHeartbeatAt.toISOString(),
      lastError: runtime.lastError,
    };
  });
}
