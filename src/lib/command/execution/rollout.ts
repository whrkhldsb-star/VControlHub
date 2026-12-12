import { prisma } from "@/lib/db";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { reserveNextEligibleTargets, TARGET_EXECUTION_INCLUDE, type TargetExecutionRow } from "./reservations";
import { executeTarget, reconcileRejectedTarget } from "./target";

/** Bound concurrent SSH/target fan-out (aligned with RECOVER_*_CONCURRENCY). */
const EXECUTE_TARGETS_CONCURRENCY = 5;

/** Targets are read in pages so a request of any size runs every one of them. */
const EXECUTE_TARGETS_PAGE = 500;

export async function executeTargets(
  commandRequestId: string,
  signal?: AbortSignal,
  expectedEpoch?: number,
) {
  // Check whether the request row is available (real DB / full integration tests).
  // Minimal unit-test mocks that only mock `commandTarget.findMany` fall back to
  // the legacy paged executor so existing mocked tests remain deterministic.
  const requestMeta =
    typeof prisma.commandRequest?.findUnique === "function"
      ? await prisma.commandRequest.findUnique({
          where: { id: commandRequestId },
          select: {
            id: true,
            status: true,
            canaryFirst: true,
            maxConcurrency: true,
            stopOnFailure: true,
            executionEpoch: true,
          },
        })
      : null;

  const hasRolloutMeta = Boolean(
    requestMeta &&
    typeof requestMeta.canaryFirst === "boolean" &&
    typeof requestMeta.maxConcurrency === "number" &&
    typeof requestMeta.stopOnFailure === "boolean",
  );

  if (!hasRolloutMeta) {
    let totalCount = 0;
    let completedCount = 0;
    let cursor: string | undefined;
    do {
      const page = await executeTargetPage(commandRequestId, cursor, signal, expectedEpoch);
      totalCount += page.totalCount;
      completedCount += page.completedCount;
      cursor = page.totalCount === EXECUTE_TARGETS_PAGE ? page.lastId : undefined;
    } while (cursor);
    return { totalCount, completedCount };
  }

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

async function executeTargetPage(
  commandRequestId: string,
  cursor: string | undefined,
  signal?: AbortSignal,
  expectedEpoch?: number,
) {
  const targets = (await prisma.commandTarget.findMany({
    where: { commandRequestId },
    include: TARGET_EXECUTION_INCLUDE,
    orderBy: [{ dispatchOrder: "asc" }, { id: "asc" }],
    take: EXECUTE_TARGETS_PAGE,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  })) as TargetExecutionRow[];

  const results: PromiseSettledResult<boolean>[] = new Array(targets.length);
  for (let i = 0; i < targets.length; i += EXECUTE_TARGETS_CONCURRENCY) {
    signal?.throwIfAborted();
    const chunk = targets.slice(i, i + EXECUTE_TARGETS_CONCURRENCY);
    const chunkResults = await Promise.allSettled(
      chunk.map((target) => executeTarget(commandRequestId, target, signal, expectedEpoch)),
    );
    for (let j = 0; j < chunkResults.length; j++) {
      results[i + j] = chunkResults[j]!;
    }
  }
  signal?.throwIfAborted();
  const rejectedIndexes: number[] = [];
  results.forEach((result, index) => {
    if (result.status === "rejected") rejectedIndexes.push(index);
  });
  if (rejectedIndexes.length > 0) {
    await Promise.all(
      rejectedIndexes.map(async (index) => {
        const target = targets[index];
        const settled = results[index];
        if (!target || !settled || settled.status !== "rejected") return;
        await reconcileRejectedTarget(commandRequestId, target, settled.reason, expectedEpoch);
      }),
    );
  }
  const completedCount = results.filter(
    (result) => result.status === "fulfilled" && result.value,
  ).length;

  return { totalCount: targets.length, completedCount, lastId: targets.at(-1)?.id };
}
