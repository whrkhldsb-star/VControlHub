import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { reserveNextEligibleTargets } from "./reservations";
import { executeTarget, reconcileRejectedTarget } from "./target";

export async function executeTargets(
  commandRequestId: string,
  signal?: AbortSignal,
  expectedEpoch?: number,
) {
  const active = new Map<string, Promise<{ targetId: string; succeeded: boolean; error?: unknown }>>();
  let completedCount = 0;
  let totalCount = 0;

  for (;;) {
    signal?.throwIfAborted();
    const batch = await reserveNextEligibleTargets(
      commandRequestId,
      expectedEpoch,
      new Set(active.keys()),
    ).catch(async error => {
      // A changed review blocks the next admission; peers already dispatched must save their outcomes first.
      await Promise.allSettled(active.values());
      throw error;
    });
    totalCount = Math.max(totalCount, batch.totalTargets);

    for (const target of batch.targets) {
      if (active.has(target.id)) continue;
      const promise = executeTarget(commandRequestId, target, signal, expectedEpoch)
        .then((succeeded) => ({ targetId: target.id, succeeded }))
        .catch(async (error) => {
          if (error instanceof LeaseLostError || signal?.aborted) {
            return { targetId: target.id, succeeded: false, error };
          }
          // Reconcile immediately instead of leaving the target RUNNING until page end.
          await reconcileRejectedTarget(commandRequestId, target, error, expectedEpoch);
          return { targetId: target.id, succeeded: false };
        });
      active.set(target.id, promise);
    }

    if (active.size === 0) {
      if (batch.done || batch.targets.length === 0) break;
      continue;
    }

    // Slot refill: wake as soon as ANY single active target finishes.
    const finished = await Promise.race(active.values());
    active.delete(finished.targetId);
    if (finished.error) {
      // Wait for remaining in-flight promises to observe abort/lease-loss before throwing.
      await Promise.allSettled(active.values());
      throw finished.error;
    }
    if (finished.succeeded) {
      completedCount += 1;
    }
  }

  return { totalCount, completedCount };
}
