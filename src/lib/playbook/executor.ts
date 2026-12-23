import type { Prisma } from "@prisma/client";
/** Durable Playbook chain executor.
 *
 * The parent `playbook.run` job owns the chain lease. Command steps create a
 * real CommandRequest and wait for its terminal state; the request id is
 * persisted before waiting so a reclaimed parent job resumes instead of
 * dispatching the command twice.
 */

import { canReceivePlaybookNotification } from "./notification-recipient";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db";
import { ForbiddenError } from "@/lib/errors";
import { createCommandRequest } from "@/lib/command/service";
import { commandRequestTitle } from "@/lib/command/schema";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { recordJobEvent } from "@/lib/job/events";
import { createNotification } from "@/lib/notification/service";
import { fetchWebhookSafely } from "@/lib/security/webhook-url";
import { renderPlaybookCommand } from "./execution-definition";

import type { PlaybookRecord, PlaybookStep, PlaybookStepResult } from "./types";
import { describeWebhookStep, redactWebhookResult } from "./webhook-result";
import { MAX_PLAYBOOK_RETRIES, playbookStepsSchema, playbookRetrySchema } from "./schema";
import { toJsonValue } from "@/lib/db/json";
import { COMMAND_TERMINAL, assertCommandRetryable, terminalOutcome, waitForCommand } from "./command-wait";
import { CommandOutcomeUnknownError, NonRetryableStepError, summaryCodeOf } from "./step-errors";

const TRUNCATE_AT = 280;

class WebhookOutcomeUnknownError extends NonRetryableStepError {}

class SideEffectAlreadyDispatchedError extends NonRetryableStepError {
  constructor(message: string) {
    super(message);
    this.name = "SideEffectAlreadyDispatchedError";
  }
}

function truncate(input: string, max = TRUNCATE_AT): string {
  return input.length <= max ? input : `${input.slice(0, max)}…`;
}

function nowIso(): string {
  return new Date().toISOString();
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
    error: truncate(error instanceof Error ? error.message : String(error)),
  };
}

async function persistProgress(runId: string, results: PlaybookStepResult[], version?: number, db: Prisma.TransactionClient = prisma): Promise<void> {
  const persisted = await db.playbookRun.updateMany({
    where: { id: runId, status: "running", version },
    data: { stepResults: toJsonValue(results) },
  });
  if (persisted.count !== 1 && version !== undefined) throw new LeaseLostError(runId);
  if (persisted.count !== 1) throw new NonRetryableStepError("Playbook run is no longer running");
}

type ReviewedCommandGuard = (tx: Prisma.TransactionClient, stepId: string, command: string, ids: string[]) => Promise<string[]>;

async function dispatchStep(input: {
  reviewedCommand?: ReviewedCommandGuard;
  step: PlaybookStep;
  playbookId: string;
  runId: string;
  requesterId: string;
  teamId: string | null;
  results: PlaybookStepResult[];
  existing?: PlaybookStepResult;
  /** 0-based attempt within step.retry+1; each attempt gets a distinct command + idempotency key. */
  attempt: number;
  attemptStartedAt: string;
  version?: number;
  checkLease?: () => Promise<void>;
  checkWrite?: (tx: Prisma.TransactionClient) => Promise<void>;
  onProgress?: (progress: string) => Promise<unknown>;
  signal?: AbortSignal;
  beforeDispatch?: () => Promise<void>;
}): Promise<string> {
  input.signal?.throwIfAborted();
  const { step } = input;
  switch (step.type) {
    case "run_command": {
      const live = input.results.find((result) => result.stepId === step.id);
      const idempotencyKey = `playbook:${input.runId}:step:${step.id}:a${input.attempt}`;
      // A crash may leave the persisted deadline with no request ID. Look up
      // that exact attempt before deciding whether its deadline has expired.
      const lookup = live?.commandRequestId ? { id: live.commandRequestId } : live?.deadlineAt ? { idempotencyKey } : null;
      const prior = lookup && await prisma.commandRequest.findUnique({
        where: { ...lookup, requesterId: input.requesterId, teamId: input.teamId },
        select: { id: true, status: true, createdAt: true },
      });
      let commandRequestId = prior?.id;
      if (commandRequestId && prior && COMMAND_TERMINAL.has(prior.status)) return terminalOutcome(commandRequestId, prior.status);
      const startedAt = prior?.createdAt?.getTime() ?? Date.parse(live?.startedAt ?? input.attemptStartedAt);
      const deadline = live?.deadlineAt ? Date.parse(live.deadlineAt) : startedAt + step.timeoutSec * 1000;
      if (!Number.isFinite(deadline)) throw new NonRetryableStepError("Invalid command attempt deadline");
      if (!commandRequestId) {
        const running: PlaybookStepResult = {
          stepId: step.id, status: "running", startedAt: nowIso(), completedAt: "", summary: "",
          attempt: input.attempt, deadlineAt: new Date(deadline).toISOString(),
        };
        const index = input.results.findIndex((result) => result.stepId === step.id);
        if (index >= 0) input.results[index] = running;
        else input.results.push(running);
        await persistProgress(input.runId, input.results, input.version);
        await input.beforeDispatch?.();
        input.signal?.throwIfAborted();
        if (Date.now() >= deadline) throw new Error("Command attempt deadline expired");
        const payload = {
          title: commandRequestTitle(`Playbook ${input.playbookId}: `, step.name || step.id),
          // The renderer the proposal classified the command with (execution-definition.ts).
          command: renderPlaybookCommand(step.config.command, step.config.variables),
          reason: `Playbook run ${input.runId}, step ${step.id}, attempt ${input.attempt + 1}`,
          submissionMode: "user" as const,
          requesterId: input.requesterId,
          teamId: input.teamId ?? null,
          // Distinct key per attempt so a FAILED first try is not idempotency-replayed
          // as a "success path" that immediately fails waitForCommand again.
          idempotencyKey,
          serverIds: step.config.serverIds,
        };
        const reviewed = input.reviewedCommand;
        const request = input.version === undefined && !reviewed ? await createCommandRequest(payload) : await createCommandRequest(
          payload, undefined, undefined, async (tx, id) => {
            await input.checkWrite?.(tx);
            input.signal?.throwIfAborted();
            if (Date.now() >= deadline) throw new Error("Command attempt deadline expired");
            running.commandRequestId = id;
            await persistProgress(input.runId, input.results, input.version, tx);
          },
          ...(reviewed ? [{ reviewedPlaybookGuard: (tx: Prisma.TransactionClient, command: string, ids: string[]) => reviewed(tx, step.id, command, ids) }] as const : []),
        );
        commandRequestId = request.id;
        running.commandRequestId = commandRequestId;
        running.summary = `command request ${commandRequestId} dispatched (attempt ${input.attempt + 1})`;
        running.summaryCode = "command_dispatched";
        await persistProgress(input.runId, input.results, input.version);
      }
      return waitForCommand(commandRequestId, step.timeoutSec, deadline, input);
    }
    case "send_notification": {
      const deliveryId = "playbook-" + createHash("sha256").update(JSON.stringify([input.runId, step.id])).digest("hex");
      const prior = input.results.find((r) => r.stepId === step.id);
      const startedAt = prior?.startedAt ?? input.attemptStartedAt;
      const deadline = prior?.deadlineAt ? Date.parse(prior.deadlineAt) : Date.parse(startedAt) + step.timeoutSec * 1000;
      const timeout = new NonRetryableStepError(`Notification step timed out after ${step.timeoutSec}s`);
      const controller = new AbortController();
      const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal;
      const assertRecipient = async (db?: Prisma.TransactionClient) => {
        if (!await canReceivePlaybookNotification(step.config.recipientUserId, input.teamId, db)) {
          throw new NonRetryableStepError(`notification recipient outside customer scope: ${step.config.recipientUserId}`);
        }
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      let markerWrite: Promise<PlaybookStepResult> | undefined;
      try {
        if (!Number.isFinite(deadline) || Date.now() >= deadline) throw timeout;
        if (!prior?.deadlineAt) {
          const receipt: PlaybookStepResult = {
            stepId: step.id, status: "running", startedAt, completedAt: "", summary: "",
            ...prior, attempt: input.attempt, deadlineAt: new Date(deadline).toISOString(),
          };
          const index = input.results.findIndex((r) => r.stepId === step.id);
          if (index < 0) input.results.push(receipt);
          else input.results[index] = receipt;
          await persistProgress(input.runId, input.results, input.version);
          if (Date.now() >= deadline) throw timeout;
        }
        const expired = new Promise<never>((_, reject) => {
          timer = setTimeout(() => { controller.abort(timeout); reject(timeout); }, deadline - Date.now());
        });
        const deliver = async () => {
          await assertRecipient();
          signal.throwIfAborted();
          if (prior?.sideEffectDispatched) {
            const stored = await prisma.notification.findUnique({ where: { id: deliveryId }, select: { id: true } });
            if (!stored) throw new SideEffectAlreadyDispatchedError(`notification step ${step.id} was already dispatched; outcome unknown`);
          } else {
            markerWrite = markSideEffectDispatched({ ...input, signal, deadlineAt: new Date(deadline).toISOString() }, step.id);
            await markerWrite;
            await createNotification({
              userId: step.config.recipientUserId, type: "playbook", title: step.config.subject,
              message: step.config.body, teamId: input.teamId,
            }, deliveryId, {
              signal, deadline,
              beforeInsert: async (tx) => { await input.checkWrite?.(tx); await assertRecipient(tx); },
            });
          }
          if (Date.now() >= deadline) throw timeout;
          return `notification sent to ${step.config.recipientUserId}`;
        };
        return await Promise.race([deliver(), expired]);
      } catch (error) {
        input.signal?.throwIfAborted();
        if (error === timeout || Date.now() >= deadline) {
          const stored = await prisma.notification.findUnique({ where: { id: deliveryId }, select: { id: true } }).catch(() => null);
          if (stored) throw new NonRetryableStepError(`${timeout.message}; notification was stored`);
          throw timeout;
        }
        throw error;
      } finally {
        clearTimeout(timer);
        // A pending progress write must settle before the final failed receipt.
        if (controller.signal.aborted) await markerWrite?.catch(() => undefined);
      }
    }
    case "call_webhook": {
      // A webhook can have non-idempotent effects. Never replay an unconfirmed dispatch on reclaim.
      const priorWebhook = input.results.find((r) => r.stepId === step.id);
      const label = describeWebhookStep(step);
      if (priorWebhook?.sideEffectDispatched) {
        throw new SideEffectAlreadyDispatchedError(
          `${label}: already dispatched (at-most-once)`,
        );
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(1, step.timeoutSec) * 1_000);
      try {
        const marker = await markSideEffectDispatched(input, step.id);
        const result = await fetchWebhookSafely(step.config.url, {
          method: step.config.method,
          headers: step.config.headers && Object.keys(step.config.headers).length ? step.config.headers : { "Content-Type": "application/json" },
          body: step.config.method === "GET" ? undefined : step.config.body,
          signal: input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal,
          failOnBodyReadError: true, beforeSend: input.beforeDispatch,
        }).catch((error: unknown) => {
          if (error instanceof ForbiddenError || error instanceof LeaseLostError) throw error;
          // Only the check before sending throws.
          return { ok: false as const, dispatched: false, error: "blocked before dispatch" };
        });
        if (!result.ok) {
          if (result.dispatched) throw new WebhookOutcomeUnknownError(`${label}: delivery outcome unknown`);
          delete marker.sideEffectDispatched;
          throw new Error(`${label}: ${result.error}`);
        }
        marker.httpStatus = result.response.status;
        const receipt = describeWebhookStep(step, marker);
        if (!result.response.ok) {
          // An HTTP error need not mean the remote action was rolled back.
          // Retry a confirmed HTTP failure only for an idempotent method.
          if (step.config.method !== "GET" && step.config.method !== "PUT") throw new NonRetryableStepError(receipt);
          delete marker.sideEffectDispatched;
          throw new Error(receipt);
        }
        return receipt;
      } finally {
        clearTimeout(timer);
      }
    }
  }
}

/**
 * Persist a "running + sideEffectDispatched" marker for a step BEFORE its
 * non-idempotent side effect fires. On worker reclaim, dispatchStep sees this
 * marker and refuses to replay the side effect (at-most-once), instead of
 * silently double-sending a webhook/notification.
 */
async function markSideEffectDispatched(
  input: { runId: string; attempt: number; version?: number; deadlineAt?: string; results: PlaybookStepResult[]; existing?: PlaybookStepResult; signal?: AbortSignal; beforeDispatch?: () => Promise<void> },
  stepId: string,
): Promise<PlaybookStepResult> {
  const marker: PlaybookStepResult = {
    stepId,
    status: "running",
    startedAt: input.existing?.startedAt ?? nowIso(),
    completedAt: "",
    summary: `side effect dispatched`,
    sideEffectDispatched: true, attempt: input.attempt, ...(input.deadlineAt ? { deadlineAt: input.deadlineAt } : {}),
  };
  const index = input.results.findIndex((result) => result.stepId === stepId);
  if (index >= 0) input.results[index] = marker;
  else input.results.push(marker);
  input.signal?.throwIfAborted();
  await persistProgress(input.runId, input.results, input.version);
  await input.beforeDispatch?.();
  input.signal?.throwIfAborted();
  return marker;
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
  const rejectPlan = (message: string, stepId = "playbook") => ({
    results: [...results, failedResult({ id: stepId }, new Error(message), nowIso())],
    summary: message,
  });
  // Stored JSON and queued snapshots can predate import validation. Check the
  // entire budget before the first step can dispatch, including on reclaim.
  const parsed = playbookStepsSchema.safeParse(input.playbook.steps);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const index = issue.path[0];
    const step = typeof index === "number" ? input.playbook.steps[index] : undefined;
    const id = typeof step?.id === "string" ? step.id : undefined;
    if (issue.code === "custom" && issue.path[1] === "id") return rejectPlan("Step id is used by more than one step");
    if (step?.type === "call_webhook") return rejectPlan(describeWebhookStep(step, { status: "failed" }), id);
    return rejectPlan(`Invalid playbook ${issue.path.join(".") || "steps"}: ${issue.message}`, id);
  }
  const steps = parsed.data;
  results = (input.resumeResults ?? []).map((result) =>
    redactWebhookResult(steps.find((step) => step.id === result.stepId), result),
  );
  if (!playbookRetrySchema.safeParse(chainRetry).success) {
    return rejectPlan(`Playbook chainRetry must be an integer from 0 to ${MAX_PLAYBOOK_RETRIES}`);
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
    await input.onProgress?.(`step ${index + 1}/${totalSteps}: ${progressLabel} ${result.status}`);
    await recordJobEvent({
      jobId: input.eventJobId ?? input.runId,
      type: "progress",
      level: result.status === "failed" ? "warn" : "info",
      message: `step ${step.id} ${result.status} (${index + 1}/${totalSteps})`,
      payload: { stepId: step.id, status: result.status, stepIndex: index, totalSteps },
    });
    if (result.status === "failed" && !input.dryRun) break;
  }

  const okCount = results.filter((result) => result.status === "ok").length;
  const failedCount = results.filter((result) => result.status === "failed").length;
  const dryRunCount = results.filter((result) => result.status === "dry_run").length;
  return {
    results,
    summary: input.dryRun
      ? `dry-run: ${dryRunCount}/${totalSteps} steps planned`
      : `completed ${okCount}/${totalSteps} steps${failedCount ? `, ${failedCount} failed` : ""}`,
  };
}
