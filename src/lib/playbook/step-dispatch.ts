import type { Prisma } from "@prisma/client";
import { canReceivePlaybookNotification } from "./notification-recipient";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db";
import { ForbiddenError } from "@/lib/errors";
import { createCommandRequest } from "@/lib/command/service";
import { commandRequestTitle } from "@/lib/command/schema";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { createNotification } from "@/lib/notification/service";
import { fetchWebhookSafely } from "@/lib/security/webhook-url";
import { renderPlaybookCommand } from "./execution-definition";
import type { PlaybookStep, PlaybookStepResult } from "./types";
import { describeWebhookStep } from "./webhook-result";
import { toJsonValue } from "@/lib/db/json";
import { COMMAND_TERMINAL, terminalOutcome, waitForCommand } from "./command-wait";
import { NonRetryableStepError } from "./step-errors";

export class WebhookOutcomeUnknownError extends NonRetryableStepError {}

class SideEffectAlreadyDispatchedError extends NonRetryableStepError {
  constructor(message: string) {
    super(message);
    this.name = "SideEffectAlreadyDispatchedError";
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

export async function persistProgress(runId: string, results: PlaybookStepResult[], version?: number, db: Prisma.TransactionClient = prisma): Promise<void> {
  const persisted = await db.playbookRun.updateMany({
    where: { id: runId, status: "running", version },
    data: { stepResults: toJsonValue(results) },
  });
  if (persisted.count !== 1 && version !== undefined) throw new LeaseLostError(runId);
  if (persisted.count !== 1) throw new NonRetryableStepError("Playbook run is no longer running");
}

export type ReviewedCommandGuard = (tx: Prisma.TransactionClient, stepId: string, command: string, ids: string[]) => Promise<string[]>;

export async function dispatchStep(input: {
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
        const { reviewedCommand } = input;
        const request = await createCommandRequest(payload, undefined, undefined, async (tx, id) => {
          await input.checkWrite?.(tx);
          input.signal?.throwIfAborted();
          if (Date.now() >= deadline) throw new Error("Command attempt deadline expired");
          running.commandRequestId = id;
          await persistProgress(input.runId, input.results, input.version, tx);
        }, {
          origin: "PLAYBOOK",
          ...(reviewedCommand && { reviewedPlaybookGuard: (tx, command, ids) => reviewedCommand(tx, step.id, command, ids) }),
        });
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
          failOnBodyReadError: true, beforeSend: input.beforeDispatch, // The only part that throws.
        }).catch((error: unknown) => {
          if (error instanceof ForbiddenError || error instanceof LeaseLostError) throw error;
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
