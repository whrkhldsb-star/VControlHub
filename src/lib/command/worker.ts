import { runIntervalTick } from "@/lib/job/drain";
import { createLogger } from "@/lib/logging";
import { getRuntimeSettingNumber } from "@/lib/settings/runtime";
import { createSingletonIntervalWorker } from "@/lib/workers/singleton-interval-worker";
import { recoverCommandOutcomes } from "./outcome-hooks";

import {
  recoverQueuedApprovedCommandRequests,
  recoverStaleRunningCommandRequests,
} from "./service";

const logger = createLogger("command-maintenance-worker");

const commandMaintenanceWorker = createSingletonIntervalWorker({
  globalKey: "__vcontrolhubCommandMaintenanceWorker",
  resolveIntervalMs: getCommandReconcileIntervalMs,
  tick: (state, reason) => {
    void runIntervalTick(
      state,
      ({ canClaim }) => reconcileStaleCommandsOnce(reason, canClaim),
      () => logger.warn("Skipping command reconciliation because a previous tick is still running", { reason }),
    );
  },
  onStarted: (_state, intervalMs) => {
    logger.info("Command maintenance worker started", { intervalMs });
  },
});

async function getCommandReconcileIntervalMs() {
  try {
    return await getRuntimeSettingNumber("runtime.commandReconcileIntervalMs");
  } catch (error) {
    logger.error("Command maintenance worker failed to resolve interval; not started", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

async function reconcileStaleCommandsOnce(reason: string, canClaim: () => boolean) {
  try {
    const queued = await recoverQueuedApprovedCommandRequests();
    if (queued.enqueued > 0) {
      logger.warn("Re-enqueued approved command requests", { reason, enqueued: queued.enqueued });
    }

    if (!canClaim()) return;
    const result = await recoverStaleRunningCommandRequests();
    if (result.recovered > 0) {
      logger.warn("Recovered stale command requests", { reason, recovered: result.recovered });
    }

    if (!canClaim()) return;
    for (const { submitter, recovered } of await recoverCommandOutcomes()) {
      if (recovered > 0) logger.warn("Recorded command outcomes their submitter had missed", { reason, submitter, recovered });
    }
  } catch (error) {
    logger.error("Command reconciliation failed", {
      reason,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function startCommandMaintenanceWorker() {
  return (await commandMaintenanceWorker.start()).state;
}

export function stopCommandMaintenanceWorkerForTests() {
  commandMaintenanceWorker.stopForTests();
}
