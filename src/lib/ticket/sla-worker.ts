import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { config } from "@/lib/config/env";
import { enqueueTickIfIdle } from "@/lib/job/active-job";
import { computeLeaseMs } from "@/lib/job/lease";
import { defineJob } from "@/lib/job/runner";
import { createLogger } from "@/lib/logging";
import { escalateBreachedTickets } from "./sla";

const logger = createLogger("ticket-sla-worker");
export const TICKET_SLA_JOB_TYPE = "ticket.sla-escalate";
const INTERVAL_MS = 60_000;
const WORKER_ID = `${config.app.hostname || "vcontrolhub"}:ticket-sla:${process.pid}`;

const worker = defineJob({
  type: TICKET_SLA_JOB_TYPE,
  workerId: WORKER_ID,
  globalKey: "__vcontrolhubTicketSlaWorker",
  intervalMs: INTERVAL_MS,
  leaseMs: computeLeaseMs("ticket-sla"),
  retryAfterMs: INTERVAL_MS,
  keepLatest: 25,
  progress: encodeStructuredMessage({ code: "backend.stored.progress.ticketSla" }),
  beforePoll: reason => enqueueTickIfIdle({
    type: TICKET_SLA_JOB_TYPE,
    lockNamespace: "ticket-sla-enqueue",
    title: "Ticket SLA escalation sweep",
    priority: -10,
    maxAttempts: 3,
  }, reason),
  async run({ signal }) {
    return { result: { escalated: await escalateBreachedTickets({ signal }) } };
  },
  afterFailure(job, error, reason) {
    logger.error("Ticket SLA escalation failed", { reason, jobId: job.id, error: localizeStoredSentence(error, "en") });
  },
  onBusy(reason) {
    logger.warn("Skipping ticket SLA tick because a previous tick is still running", { reason });
  },
  onStarted(intervalMs) {
    logger.info("ticket SLA durable job worker started", { workerId: WORKER_ID, intervalMs });
  },
});

export function runTicketSlaJobWorkerOnce(reason = "manual") {
  return worker.runNext(reason);
}

export async function startTicketSlaWorker() {
  return (await worker.startWorker()).state;
}

export const stopTicketSlaWorkerForTests = worker.stop;
