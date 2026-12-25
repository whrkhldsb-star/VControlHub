import { WORKER_DESCRIPTIONS, type LeasedWorkerId } from "@/lib/workers/definitions";

/** How long one claim of the worker's jobs may run before another process may take it over. */
export function computeLeaseMs(workerId: LeasedWorkerId): number {
  return WORKER_DESCRIPTIONS.find(worker => worker.id === workerId)!.leaseMs!;
}
