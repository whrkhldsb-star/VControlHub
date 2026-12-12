import { config } from "@/lib/config/env";
import { computeLeaseMs } from "@/lib/job/lease";
import { defineJob } from "@/lib/job/runner";
import { createLogger } from "@/lib/logging";
import { isRecord } from "@/lib/type-guards";
import { deliverQueuedEvent } from "./service-outbound";
import { adoptLegacyTicketJobs, ITSM_OUTBOUND_JOB_TYPE, readTicketSnapshot } from "./outbox";

export { ITSM_OUTBOUND_JOB_TYPE };
const logger = createLogger("itsm-outbound-worker");

const worker = defineJob({
  type: ITSM_OUTBOUND_JOB_TYPE,
  workerId: `${config.app.hostname || "vcontrolhub"}:itsm-outbound:${process.pid}`,
  globalKey: "__vcontrolhubItsmOutboundWorker",
  intervalMs: 5_000,
  leaseMs: computeLeaseMs("itsm-outbound"),
  retryAfterMs: 30_000,
  progress: "Delivering ITSM event",
  async run({ job, signal }) {
    const { payload } = job;
    if (isRecord(payload) && typeof payload.eventId === "string") {
      const result = await deliverQueuedEvent(payload.eventId, { signal });
      if (result.failed > 0) throw new Error(`${result.failed} ITSM connection(s) failed; ${result.sent} delivered`);
      return { result };
    }
    const review = await adoptLegacyTicketJobs(readTicketSnapshot(payload).ticketId, job.id);
    if (review.length) throw new Error(`Platform ownership review required for ITSM receipts: ${review.join(", ")}`);
    return { result: { sent: 0, failed: 0 } };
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
