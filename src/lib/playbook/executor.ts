import { playbookProgress, playbookSummary } from "./run-messages";
import { encodeStructuredMessage, limitStoredMessage } from "@/lib/i18n/structured-message";
import type { Prisma } from "@prisma/client";
/** Durable Playbook chain executor.
 *
 * The parent `playbook.run` job owns the chain lease. Command steps create a
 * real CommandRequest and wait for its terminal state; the request id is
 * persisted before waiting so a reclaimed parent job resumes instead of
 * dispatching the command twice.
 */

import { prisma } from "@/lib/db";
import { ForbiddenError } from "@/lib/errors";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { recordJobEvent } from "@/lib/job/events";

import type { PlaybookRecord, PlaybookStep, PlaybookStepResult } from "./types";
import { describeWebhookStep, redactWebhookResult } from "./webhook-result";
import { MAX_PLAYBOOK_RETRIES, playbookStepsSchema, playbookRetrySchema } from "./schema";
import { assertCommandRetryable } from "./command-wait";
import { CommandOutcomeUnknownError, NonRetryableStepError, summaryCodeOf } from "./step-errors";
import {
  WebhookOutcomeUnknownError,
  nowIso,
  persistProgress,
  type ReviewedCommandGuard,
  dispatchStep,
} from "./step-dispatch";

const TRUNCATE_AT = 280;

function truncate(input: string, max = TRUNCATE_AT): string {
  return input.length <= max ? input : `${input.slice(0, max)}…`;
}

function describeStep(step: PlaybookStep): string {
  switch (step.type) {
    case "run_command":
      return `run_command "${truncate(step.config.command, 80)}" on ${step.config.serverIds.length} server(s)`;
    case "send_notification":
      return `send_notification "${truncate(step.config.subject, 60)}" to ${step.config.recipientUserId}`;
    case "call_webhook":
      return describeWebhookStep(step);
  }
}

function failedResult(step: Pick<PlaybookStep, "id"> & { type?: PlaybookStep["type"] }, error: unknown, startedAt: string): PlaybookStepResult {
  // Only a command step's failure has a fixed wording; anything else keeps its own text.
  const summaryCode = step.type === "run_command" ? summaryCodeOf(error) ?? "command_failed" : undefined;
  return {
    stepId: step.id,
    status: "failed",
    startedAt,
    completedAt: nowIso(),
    summary: "",
    ...(summaryCode ? { summaryCode } : {}),
    ...(error instanceof CommandOutcomeUnknownError || error instanceof WebhookOutcomeUnknownError ? { outcomeUnknown: true } : {}),
    error: limitStoredMessage(error instanceof Error ? error.message : String(error), TRUNCATE_AT),
  };
}

async function executeWithRetries<T>(
  attempts: number,
  run: () => Promise<T>,
  onRetry?: (error: unknown) => Promise<void>,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      lastError = error;
      // A refusal to replay a dispatched side effect must not be retried (the
      // retry would undo the marker and fire it anyway), nor may a command whose
      // cancellation was never confirmed (it may still be running).
      if (error instanceof NonRetryableStepError || error instanceof ForbiddenError || error instanceof LeaseLostError) throw error;
      if (attempt + 1 < attempts) await onRetry?.(error);
    }
  }
  throw lastError;
}

export async function executePlaybookChain(input: {
  reviewedCommand?: ReviewedCommandGuard;
  playbook: Pick<PlaybookRecord, "id" | "steps"> & { chainRetry?: number };
  runId: string;
  dryRun: boolean;
  requesterId?: string;
  teamId?: string | null;
  resumeResults?: PlaybookStepResult[];
  version?: number;
  checkLease?: () => Promise<void>;
  checkWrite?: (tx: Prisma.TransactionClient) => Promise<void>;
  onProgress?: (progress: string) => Promise<unknown>;
  eventJobId?: string;
  signal?: AbortSignal;
  beforeDispatch?: () => Promise<void>;
}): Promise<{ results: PlaybookStepResult[]; summary: string }> {
  const { chainRetry = 0 } = input.playbook;
  let results: PlaybookStepResult[] = [];
  const rejectPlan = (message: string, stepId = "playbook", summary = message) => ({
    results: [...results, failedResult({ id: stepId }, new Error(message), nowIso())],
    summary,
  });
  // Stored JSON and queued snapshots can predate import validation. Check the
  // entire budget before the first step can dispatch, including on reclaim.
  const parsed = playbookStepsSchema.safeParse(input.playbook.steps);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const index = issue.path[0];
    const step = typeof index === "number" ? input.playbook.steps[index] : undefined;
    const id = typeof step?.id === "string" ? step.id : undefined;
    if (issue.code === "custom" && issue.path[1] === "id") return rejectPlan(encodeStructuredMessage({ code: "backend.stored.duplicateStep" }));
    if (step?.type === "call_webhook") return rejectPlan(describeWebhookStep(step, { status: "failed" }), id, encodeStructuredMessage({ code: "backend.stored.invalidWebhook" }));
    return rejectPlan(encodeStructuredMessage({ code: "backend.stored.invalidPlan", params: { field: issue.path.join(".") || "steps", message: issue.message } }), id);
  }
  const steps = parsed.data;
  results = (input.resumeResults ?? []).map((result) =>
    redactWebhookResult(steps.find((step) => step.id === result.stepId), result),
  );
  if (!playbookRetrySchema.safeParse(chainRetry).success) {
    return rejectPlan(encodeStructuredMessage({ code: "backend.stored.invalidRetry", params: { limit: MAX_PLAYBOOK_RETRIES } }));
  }
  const totalSteps = steps.length;
  let remaining = chainRetry;
  for (const prior of results) {
    const step = steps.find((item) => item.id === prior.stepId);
    if (step) remaining -= Math.floor((prior.attempt ?? 0) / (1 + step.retry));
  }

  for (let index = 0; index < totalSteps; index += 1) {
    const step = steps[index]!;
    const existingIndex = results.findIndex((result) => result.stepId === step.id);
    const existing = existingIndex >= 0 ? results[existingIndex] : undefined;
    if (existing?.outcomeUnknown || existing?.status === "failed") break;
    if (existing && ["ok", "dry_run"].includes(existing.status)) continue;

    const startedAt = existing?.startedAt || nowIso();
    let result: PlaybookStepResult;
    if (input.dryRun) {
      result = {
        stepId: step.id,
        status: "dry_run",
        startedAt,
        completedAt: nowIso(),
        summary: `dry-run: ${describeStep(step)}`,
        summaryCode: "dry_run",
      };
    } else {
      try {
        let attemptIndex = existing?.attempt ?? 0;
        const summary = await executeWithRetries(
          (1 + step.retry) * (1 + Math.max(0, remaining)) - (attemptIndex % (1 + step.retry)),
          async () => {
            const attemptStartedAt = nowIso();
            input.signal?.throwIfAborted();
            await input.beforeDispatch?.();
            input.signal?.throwIfAborted();
            const attempt = attemptIndex;
            return dispatchStep({
              step,
              reviewedCommand: input.reviewedCommand,
              playbookId: input.playbook.id,
              runId: input.runId,
              requesterId: input.requesterId ?? "system",
              teamId: input.teamId ?? null,
              results,
              existing,
              attempt, attemptStartedAt, version: input.version, checkLease: input.checkLease, checkWrite: input.checkWrite,
              onProgress: input.onProgress,
              signal: input.signal,
              beforeDispatch: input.beforeDispatch,
            });
          },
          async (error) => {
            const live = results.find((item) => item.stepId === step.id);
            // The lease/permission check can throw before dispatchStep has
            // examined a marker left by the previous worker.
            if (step.type === "call_webhook" && live?.sideEffectDispatched) {
              throw new WebhookOutcomeUnknownError(describeWebhookStep(step, { outcomeUnknown: true }));
            }
            if (step.type === "run_command") {
              // Before the link to the failed attempt's command is dropped:
              // every command it may have created must be known to have
              // stopped without completing. That includes one created under
              // its idempotency key whose id never reached `results` (the
              // create or the progress write threw).
              const failedAttempt = attemptIndex;
              const ids = new Set<string>();
              if (live?.commandRequestId) ids.add(live.commandRequestId);
              try {
                const byKey = await prisma.commandRequest.findUnique({
                  where: { idempotencyKey: `playbook:${input.runId}:step:${step.id}:a${failedAttempt}` },
                  select: { id: true },
                });
                if (byKey) ids.add(byKey.id);
              } catch (lookupError) {
                throw new CommandOutcomeUnknownError(
                  `step failed (${error instanceof Error ? error.message : String(error)}) and its command could not be looked up (${lookupError instanceof Error ? lookupError.message : String(lookupError)}); not retrying`,
                );
              }
              await assertCommandRetryable([...ids], error);
            }
            input.signal?.throwIfAborted();
            if ((attemptIndex + 1) % (1 + step.retry) === 0) remaining -= 1;
            attemptIndex += 1;
            const next: PlaybookStepResult = {
              stepId: step.id, status: "running", attempt: attemptIndex, startedAt: nowIso(), completedAt: "", summary: "",
            };
            const liveIndex = results.findIndex((item) => item.stepId === step.id);
            if (liveIndex >= 0) results[liveIndex] = next;
            else results.push(next);
            await persistProgress(input.runId, results, input.version);
          },
        );
        result = {
          stepId: step.id,
          status: "ok", attempt: attemptIndex,
          startedAt,
          completedAt: nowIso(),
          summary: truncate(summary),
          // The page words these itself and links the command; `summary` is the English fallback.
          ...(step.type === "run_command" ? { summaryCode: "command_completed" as const }
            : step.type === "send_notification" ? { summaryCode: "notification_sent" as const } : {}),
          ...(existing?.commandRequestId ? { commandRequestId: existing.commandRequestId } : {}),
        };
        const live = results.find((item) => item.stepId === step.id);
        if (live?.attempt !== undefined) result.attempt = live.attempt;
        if (live?.commandRequestId) result.commandRequestId = live.commandRequestId;
        if (live?.httpStatus !== undefined) result.httpStatus = live.httpStatus;
      } catch (error) {
        if (error instanceof LeaseLostError) throw error;
        input.signal?.throwIfAborted();
        result = failedResult(step, error, startedAt);
        const live = results.find((item) => item.stepId === step.id);
        if (live?.attempt !== undefined) result.attempt = live.attempt;
        if (live?.commandRequestId) result.commandRequestId = live.commandRequestId;
        if (live?.httpStatus !== undefined) result.httpStatus = live.httpStatus;
        // Carry the marker onto the failed row. Without this the "we already
        // fired this webhook" fact is lost the moment the failure is recorded,
        // and a reclaim between this write and the run being finalized would
        // dispatch the side effect a second time.
        if (live?.sideEffectDispatched) result.sideEffectDispatched = true;
        // A lease check, progress write or transport exception can include
        // arbitrary context. Persist only the webhook's structured fields.
        if (step.type === "call_webhook") result.error = describeWebhookStep(step, result);
      }
    }

    if (existingIndex >= 0) results[existingIndex] = result;
    else {
      const liveIndex = results.findIndex((item) => item.stepId === step.id);
      if (liveIndex >= 0) results[liveIndex] = result;
      else results.push(result);
    }
    input.signal?.throwIfAborted();
    await persistProgress(input.runId, results, input.version);
    const progressLabel = step.type === "call_webhook" ? describeWebhookStep(step, result) : step.name || step.id;
    await input.onProgress?.(playbookProgress(index, totalSteps, progressLabel, result.status));
    await recordJobEvent({
      jobId: input.eventJobId ?? input.runId,
      type: "progress",
      level: result.status === "failed" ? "warn" : "info",
      message: playbookProgress(index, totalSteps, step.id, result.status),
      payload: { stepId: step.id, status: result.status, stepIndex: index, totalSteps },
    });
    if (result.status === "failed" && !input.dryRun) break;
  }

  return { results, summary: playbookSummary(results, totalSteps, input.dryRun) };
}
