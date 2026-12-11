import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { ConflictError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { getRuntimeSettingFallback, normalizeRuntimeSettingValue } from "@/lib/runtime-settings/service";
import { isRecord } from "@/lib/type-guards";
import { DEFAULT_ROLLOUT_CONCURRENCY, type CreateCommandInput } from "./schema";

type CommandContent = Pick<CreateCommandInput,
  "command" | "serverIds" | "teamId" | "requesterId" | "canaryFirst" | "maxConcurrency" | "stopOnFailure">;
export type CommandReview = { sha256: string; executionTimeoutMs: number };

/** Fixed field order, exact shell text, and the defaults createCommandRequest writes for a single target. */
export function commandContentSha256(input: CommandContent, executionTimeoutMs: number): string {
  return createHash("sha256").update(JSON.stringify([
    "execute_command:v1", input.command, input.serverIds, input.teamId ?? null, input.requesterId,
    input.canaryFirst ?? false, input.maxConcurrency ?? DEFAULT_ROLLOUT_CONCURRENCY, input.stopOnFailure ?? false,
    executionTimeoutMs,
  ])).digest("hex");
}

export function hostedActionIdFromKey(key: string | null | undefined): string | null {
  return key?.startsWith("ai-hosted-action:") ? key.slice("ai-hosted-action:".length) : null;
}

export class CommandContentChangedError extends ConflictError {
  constructor() { super(t("backend.ai.automationProposalChanged")); }
}

function storedReview(evidence: unknown) {
  return isRecord(evidence) ? evidence.reviewedCommand : undefined;
}

function sameReview(review: unknown, expected: unknown): review is CommandReview {
  return isRecord(review) && isRecord(expected) && typeof review.sha256 === "string" && typeof review.executionTimeoutMs === "number" &&
    review.sha256 === expected.sha256 && review.executionTimeoutMs === expected.executionTimeoutMs;
}

export function matchesCommandReview(evidence: unknown, expected: CommandReview): boolean {
  return sameReview(storedReview(evidence), expected);
}

/**
 * The request is locked first, then its complete target list in dispatch order. Never hash a viewer-filtered
 * include. The receipt travels with the request, since clearing a conversation can delete the original card.
 * Return the checked timeout for the transport: a later settings read must not change what was just verified.
 */
export async function verifyLockedCommandContent(
  tx: Prisma.TransactionClient, id: string, source: { idempotencyKey: string | null; policyEvidence?: unknown },
  options?: { expected?: CommandReview; reservationTargets?: readonly { id: string }[] },
): Promise<number | undefined> {
  const key = source.idempotencyKey;
  const actionId = hostedActionIdFromKey(key);
  const original = options?.expected ?? storedReview(source.policyEvidence);
  if (actionId === null && original === undefined) return;
  if (!actionId) throw new CommandContentChangedError();
  const [request] = await tx.$queryRaw<Array<Omit<CommandContent, "serverIds"> & { review: unknown }>>`
    SELECT command, "teamId", "requesterId", "canaryFirst", "maxConcurrency", "stopOnFailure",
           "policyEvidence"->'reviewedCommand' AS review
    FROM command_requests WHERE id = ${id} AND "idempotencyKey" = ${key} FOR UPDATE`;
  if (!request) throw new CommandContentChangedError();
  const { review } = request;
  if (review == null && original === undefined) {
    // Other hosted tools share this key prefix. An older execute_command request has no verifiable receipt.
    const card = await tx.aiHostedAction.findUnique({ where: { id: actionId }, select: { actionType: true } });
    if (card && card.actionType !== "execute_command") return;
  }
  // A delayed reviewer may have read the request before acquiring its lock. Do not accept a different receipt
  // in place of the one observed during that decision, even if the replacement is internally consistent.
  if (!sameReview(review, original)) throw new CommandContentChangedError();
  const targets = await tx.$queryRaw<Array<{ id: string; serverId: string; dispatchOrder: number }>>`
    SELECT id, "serverId", "dispatchOrder" FROM command_targets WHERE "commandRequestId" = ${id} ORDER BY "dispatchOrder", id FOR SHARE`;
  // The scheduler selected the canary and peers by target row id. Its earlier read must have the same order
  // as the locked rows, including when an update raced the ORDER BY and the acquisition of a row lock.
  const reservation = options?.reservationTargets;
  if ((reservation && reservation.length !== targets.length) ||
      targets.some((target, i) => target.dispatchOrder !== i || (reservation && reservation[i]?.id !== target.id))) {
    throw new CommandContentChangedError();
  }
  const keyName = "runtime.commandExecutionTimeoutMs";
  const [setting] = await tx.$queryRaw<Array<{ value: string }>>`SELECT value FROM settings WHERE key = ${keyName} FOR SHARE`;
  let timeout: number;
  try {
    timeout = setting?.value ? Number(normalizeRuntimeSettingValue(keyName, setting.value)) : getRuntimeSettingFallback(keyName);
  } catch (error) {
    if (error instanceof ValidationError) throw new CommandContentChangedError();
    throw error;
  }
  const serverIds = targets.map(target => target.serverId);
  if (review.executionTimeoutMs !== timeout || commandContentSha256({ ...request, serverIds }, timeout) !== review.sha256) {
    throw new CommandContentChangedError();
  }
  return timeout;
}
