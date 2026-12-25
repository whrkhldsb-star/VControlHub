import type { Prisma } from "@prisma/client";
import { writeAuditLog } from "@/lib/auth/audit-log";
import { apiCopy } from "@/lib/i18n/api-copy";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { toJsonValue } from "@/lib/db/json";
import { lockJobAttempt } from "@/lib/job/checkpoint";
import { enqueueJob } from "@/lib/job/service";
import { loadBoundAiOpsProvider, readAiOpsSettings } from "./provider-binding";
import { pruneReviewedJobs } from "./retention";
import { aiOpsExecutedActionSchema } from "./schema";
import { AI_OPS_SAFE_AUTONOMOUS_ACTIONS, type AiOpsExecutedAction } from "./types";

type ActionInput = Pick<AiOpsExecutedAction, "id" | "action" | "risk" | "cleanup">;
const safeSet = new Set<string>(AI_OPS_SAFE_AUTONOMOUS_ACTIONS);

/** Both effects are database writes. The caller commits them with their receipt. */
export async function executeAiOpsAction(
  input: ActionInput, tx: Prisma.TransactionClient, checkLease: () => Promise<void>,
): Promise<AiOpsExecutedAction> {
  const outcome = { id: input.id, action: input.action, risk: input.risk, ...(input.cleanup && { cleanup: input.cleanup }), executedAt: new Date().toISOString() };
  if (!safeSet.has(input.action)) return { ...outcome, executed: false, errorMessage: apiCopy("apiCopy.action.is.not.in.the.autonomous.safe.set.manual.execution.requir.54b8adc7", { v0: input.action }) };
  if (input.action === "alert.evaluate") {
    await checkLease();
    const job = await enqueueJob({
      type: "alert.evaluate", title: "Alert rule evaluation", payload: { reason: "ai.ops", actionId: input.id },
      maxAttempts: 1, priority: -10,
    }, tx);
    return { ...outcome, executed: true, jobId: job.id, result: `Alert rule evaluation queued (job ${job.id})` };
  }
  // A purge deletes only the job ids its scan froze. A recommendation stored without that scope (scans before
  // 2026-11-21 saved none, and reports are kept by count, indefinitely while scans are off) is refused, never widened
  // to every stale job.
  if (!input.cleanup) {
    return { ...outcome, executed: false, errorMessage: apiCopy("apiCopy.ai.ops.recommendationWithoutCleanupScope") };
  }
  await checkLease();
  const removed = await pruneReviewedJobs(tx, input.cleanup);
  return { ...outcome, executed: true, result: `Pruned ${removed} stale completed jobs` };
}

export function scanActionReceipts(value: unknown): AiOpsExecutedAction[] {
  return value === undefined ? [] : aiOpsExecutedActionSchema.array().parse(value);
}

export async function lockScanAttempt(tx: Prisma.TransactionClient, jobId: string, workerId: string, attempts: number) {
  await lockJobAttempt(tx, { id: jobId, workerId, attempts });
}

export function executeScanAction(
  jobId: string, workerId: string, attempts: number, action: ActionInput, signal: AbortSignal,
  expected: { providerId: string; binding: string },
) {
  return prisma.$transaction(async (tx) => {
    const checkLease = async () => {
      signal.throwIfAborted();
      await lockScanAttempt(tx, jobId, workerId, attempts);
      signal.throwIfAborted();
    };
    // Serialize with AI Ops settings writers via a dedicated transaction advisory
    // lock taken BEFORE the job row lock (avoiding global LOCK TABLE settings stalls
    // and lock-order inversions with writers that update settings then enqueue jobs).
    await lockForTransaction(tx, "ai-ops-settings", "global");
    await checkLease();
    const job = await tx.job.findUniqueOrThrow({ where: { id: jobId }, select: { payload: true } });
    const payload = job.payload && typeof job.payload === "object" && !Array.isArray(job.payload) ? job.payload : {};
    const prior = scanActionReceipts(payload.actionReceipts);
    const saved = prior.find((entry) => entry.id === action.id);
    if (saved) return saved;
    if (expected.providerId) await tx.$queryRaw`SELECT id FROM ai_providers WHERE id = ${expected.providerId} FOR SHARE`;
    const current = await readAiOpsSettings(tx);
    if (current.mode !== "autonomous" || current.providerId !== expected.providerId || current.binding !== expected.binding ||
      (current.providerId && !await loadBoundAiOpsProvider(current.providerId, tx))) {
      return { ...action, executed: false, result: "Withheld because AI Ops settings or provider authorization changed" };
    }
    const result = await executeAiOpsAction(action, tx, checkLease);
    // An acknowledgement retry must replay the receipt without duplicating the event.
    await writeAuditLog({
      actorType: "SYSTEM",
      action: "ai.ops.recommendation.execute.autonomous",
      severity: result.executed ? "INFO" : "WARNING",
      teamId: null,
      detail: {
        builtInRule: action.id.replace(/\.autonomous$/, ""),
        logId: `${jobId}:attempt:${attempts}`,
        scanJobId: jobId,
        actionId: action.id,
        action: action.action,
        result: result.result ?? result.errorMessage ?? null,
        executed: result.executed,
        jobId: result.jobId ?? jobId,
      },
    }, tx);
    const actionReceipts: AiOpsExecutedAction[] = [...prior, result];
    await tx.job.update({ where: { id: jobId }, data: { payload: { ...payload, actionReceipts: toJsonValue(actionReceipts) } } });
    await checkLease();
    return result;
  });
}
