import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { config } from "@/lib/config/env";
import { defineJob } from "@/lib/job/runner";
import { computeLeaseMs } from "@/lib/job/lease";
import { recordJobEvent } from "@/lib/job/events";
import { createLogger } from "@/lib/logging";

import { executeAndFinalizeCommand, markCommandExecutionFailed } from "./service-execution";
import {
  COMMAND_EXECUTION_JOB_TYPE,
  parseCommandExecutionJobPayload,
  type CommandExecutionJobPayload,
} from "./execution-queue";

export {
  COMMAND_EXECUTION_JOB_TYPE,
  enqueueCommandExecutionJob,
  parseCommandExecutionJobPayload,
} from "./execution-queue";

const logger = createLogger("command-execution-worker");

const workerId = `${config.app.hostname || "vcontrolhub"}:command-execution:${process.pid}`;
const commandExecutionWorker = defineJob({
  type: COMMAND_EXECUTION_JOB_TYPE,
  workerId,
  leaseMs: computeLeaseMs("command-execution"),
  globalKey: "__vcontrolhubCommandExecutionWorker",
  intervalMs: () => config.worker.commandExecutionIntervalMs,
  concurrency: 3,
  onStarted: intervalMs => logger.info("command execution durable job worker started", { intervalMs, workerId }),
  onBusy: () => logger.warn("Skipping command execution tick because a previous tick is still running"),
  onHandoff: claim => recordJobEvent({
    jobId: claim.id, type: "progress", level: "warn", workerId,
    message: encodeStructuredMessage({ code: "backend.stored.commandStopped" }), payload: { attempts: claim.attempts, handoff: true },
  }),
  async run({ job, signal, reportProgress }) {
    let payload: CommandExecutionJobPayload;
    try {
      payload = parseCommandExecutionJobPayload(job.payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Command execution task payload parse failed";
      logger.error("Command execution job payload invalid", { jobId: job.id, error: localizeStoredSentence(message, "en") });
      return { retryError: encodeStructuredMessage({ code: "backend.stored.commandInvalid" }) };
    }

    const { commandRequestId, executionEpoch } = payload;
    await reportProgress(
      encodeStructuredMessage({ code: "backend.stored.progress.commandDispatch", params: { id: commandRequestId } }),
      encodeStructuredMessage({ code: "backend.stored.progress.commandExecute", params: { id: commandRequestId } }),
    );
    const request = await executeAndFinalizeCommand(commandRequestId, signal, executionEpoch);
    const status = request?.status ?? null;
    const result = { commandRequestId, status };
    if (status === "FAILED" || status === "CANCELLED") {
      const terminalError = encodeStructuredMessage({
        code: "backend.stored.commandRequestEnded",
        params: { id: commandRequestId, status: encodeStructuredMessage({ code: `backend.stored.commandStatus.${status}` }) },
      });
      return { terminalError, result };
    }
    return { result };
  },
  async onError(error, job) {
    const { commandRequestId, executionEpoch } = parseCommandExecutionJobPayload(job.payload);
    const message = error instanceof Error ? error.message : String(error);
    try {
      await markCommandExecutionFailed(commandRequestId, error, executionEpoch);
    } catch (markError) {
      logger.error("markCommandExecutionFailed failed after execution error", markError, { jobId: job.id, commandRequestId });
    }
    logger.error("Command execution job failed", { jobId: job.id, commandRequestId, error: localizeStoredSentence(message, "en") });
    return { retryError: message };
  },
});

export function runCommandExecutionJobWorkerOnce() {
  return commandExecutionWorker.runNext().catch(error => {
    logger.error("Command execution worker tick failed", error);
    return false;
  });
}

export async function startCommandExecutionWorker(options: { intervalMs?: number } = {}) {
  return (await commandExecutionWorker.startWorker(options)).state;
}

export async function drainCommandExecutionWorker(timeoutMs = 8000) {
  return commandExecutionWorker.drain(timeoutMs);
}

export function stopCommandExecutionWorkerForTests() {
  commandExecutionWorker.stop();
}
