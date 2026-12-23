import { config } from "@/lib/config/env";
import { computeLeaseMs } from "@/lib/job/lease";
import { defineJob } from "@/lib/job/runner";
import { createLogger } from "@/lib/logging";
import { isRecord } from "@/lib/type-guards";
import { deliverQueuedEvent } from "./service-outbound";
import { ITSM_OUTBOUND_JOB_TYPE } from "@/lib/ticket";

const logger = createLogger("itsm-outbound-worker");

const worker = defineJob({
  type: ITSM_OUTBOUND_JOB_TYPE,
  workerId: `${config.app.hostname || "vcontrolhub"}:itsm-outbound:${process.pid}`,
  globalKey: "__vcontrolhubItsmOutboundWorker",
  intervalMs: 5_000,
  leaseMs: computeLeaseMs("itsm-outbound"),
  // Eight tries (scheduleDelivery) over an hour: a receiver that restarts or is updated is back by then.
  retryAfterMs: (attempt) => Math.min(30 * 60_000, 30_000 * 2 ** (attempt - 1)),
  progress: "Delivering ITSM event",
  async run({ job, signal }) {
    const { payload } = job;
    // Every delivery job names its outbox event; the upgrade settled the queued jobs of earlier releases.
    if (!isRecord(payload) || typeof payload.eventId !== "string") return { terminalError: "ITSM delivery job names no outbox event" };
    const result = await deliverQueuedEvent(payload.eventId, { signal });
    // Sent, and no answer: another try could file it twice, so it waits for somebody who asks the receiver.
    if (result.unanswered) return { terminalError: "ITSM delivery has no answer; confirm it with the receiver" };
    if (result.failed > 0) throw new Error(`${result.failed} ITSM connection(s) failed; ${result.sent} delivered`);
    return { result };
  },
  afterFailure(job, error) {
    logger.warn("ITSM outbound job attempt failed", { jobId: job.id, error });
  },
});

export function runItsmOutboundWorkerOnce() {
  return worker.runNext();
}

export const startItsmOutboundWorker = worker.startWorker;
export const stopItsmOutboundWorkerForTests = worker.stop;
