import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { getWorkerDefinitions, WORKER_DESCRIPTIONS, type WorkerId } from "./definitions";
import { failedJobPollTypes } from "./poll-health";

const logger = createLogger("worker-runtime-heartbeat");
const HEARTBEAT_INTERVAL_MS = 15_000;
const RUNTIME_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

type RuntimeHeartbeatState = {
  instanceId: string;
  startedAt: Date;
  started: Set<WorkerId>;
  failed: Map<WorkerId, string>;
  signal?: AbortSignal;
  timer?: NodeJS.Timeout;
};

const host = globalThis as typeof globalThis & { __vcontrolhubRuntimeHeartbeat?: RuntimeHeartbeatState };

function current(runtime: RuntimeHeartbeatState) {
  return host.__vcontrolhubRuntimeHeartbeat === runtime && !runtime.signal?.aborted;
}

function snapshot(runtime: RuntimeHeartbeatState, initial = false): Prisma.WorkerRuntimeCreateManyInput[] {
  const types = failedJobPollTypes();
  const impaired = new Set(WORKER_DESCRIPTIONS
    .filter(worker => worker.jobTypes.some(type => types.has(type)))
    .map(worker => worker.id));
  const lastHeartbeatAt = new Date();
  return getWorkerDefinitions().filter(worker => initial || runtime.started.has(worker.id)).map(({ id, ...worker }) => {
    const started = runtime.started.has(id);
    const unhealthy = started && impaired.has(id);
    return {
      ...worker, workerId: id, instanceId: runtime.instanceId, startedAt: runtime.startedAt, lastHeartbeatAt,
      status: started && !unhealthy ? "RUNNING" : "FAILED",
      lastError: unhealthy ? "Repeated job poll failures" : runtime.failed.get(id) ?? null,
    };
  });
}

async function markStopped(runtime: RuntimeHeartbeatState) {
  clearInterval(runtime.timer);
  await prisma.workerRuntime.updateMany({
    where: { instanceId: runtime.instanceId, workerId: { in: [...runtime.started] }, status: { not: "STOPPED" } },
    data: { status: "STOPPED", lastHeartbeatAt: new Date(), lastError: null },
  }).catch(error => logger.warn("worker runtime stop failed", error, { instanceId: runtime.instanceId }));
}

async function register(runtime: RuntimeHeartbeatState, rows: Prisma.WorkerRuntimeCreateManyInput[]) {
  if (!current(runtime)) return;
  await prisma.workerRuntime.createMany({ data: rows, skipDuplicates: true });
  // The insert may commit after the shutdown deadline, even after a following start.
  if (!current(runtime)) await markStopped(runtime);
}

async function refresh(runtime: RuntimeHeartbeatState) {
  // The healthy fleet takes one write. Only a degraded fleet needs a second group.
  const groups = Map.groupBy(snapshot(runtime), row => row.status);
  for (const rows of groups.values()) {
    if (!current(runtime)) return;
    const { status, lastHeartbeatAt, lastError } = rows[0]!;
    const { count } = await prisma.workerRuntime.updateMany({
      where: { instanceId: runtime.instanceId, workerId: { in: rows.map(row => row.workerId) }, status: { not: "STOPPED" } },
      data: { status, lastHeartbeatAt, lastError },
    });
    // A database restore or a long disconnect can leave an active worker without a row.
    if (count < rows.length) await register(runtime, rows);
  }
}

export async function startWorkerRuntimeHeartbeat(input: {
  started: WorkerId[];
  failed: Array<{ id: WorkerId; error: string }>;
}, signal?: AbortSignal) {
  if (signal?.aborted) return;
  const previous = host.__vcontrolhubRuntimeHeartbeat;
  const runtime: RuntimeHeartbeatState = {
    // PIDs are reused, including by containers with the same configured hostname.
    instanceId: `${config.app.hostname || "vcontrolhub"}:${process.pid}:${randomUUID()}`,
    startedAt: new Date(), signal, started: new Set(input.started),
    failed: new Map(input.failed.map(({ id, error }) => [id, error])),
  };
  host.__vcontrolhubRuntimeHeartbeat = runtime;
  if (previous) await markStopped(previous);
  if (!current(runtime)) return;

  await prisma.workerRuntime.deleteMany({
    where: { lastHeartbeatAt: { lt: new Date(runtime.startedAt.getTime() - RUNTIME_RETENTION_MS) } },
  });
  await register(runtime, snapshot(runtime, true));
  if (!current(runtime)) return;
  let writing = false;
  runtime.timer = setInterval(async () => {
    if (writing || !current(runtime)) return;
    writing = true;
    try {
      await refresh(runtime);
    } catch (error) {
      logger.error("worker runtime heartbeat failed", error, { instanceId: runtime.instanceId });
    } finally {
      writing = false;
    }
  }, HEARTBEAT_INTERVAL_MS);
  runtime.timer.unref?.();
}

export async function stopWorkerRuntimeHeartbeat() {
  const runtime = host.__vcontrolhubRuntimeHeartbeat;
  delete host.__vcontrolhubRuntimeHeartbeat;
  if (runtime) await markStopped(runtime);
}
