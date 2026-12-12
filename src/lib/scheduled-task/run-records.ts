import type { CommandRequestStatus, Prisma } from "@prisma/client";
import { SUPERSEDED_RUN_STATUS } from "@/lib/command";
import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { notifyTaskConsecutiveFailed } from "@/lib/notification/service";
import { ScheduledTaskDispatchChangedError } from "./dispatch-guard";
import { computeNextRun } from "./schedule";

const taskLogger = createLogger("scheduled-task");

/**
 * The worker's claim on one occurrence: `nextRunAt` holds the lease and
 * `claimedOccurrenceAt` the occurrence. Editing the schedule replaces both.
 */
export interface ScheduledTaskClaim {
	definitionVersion?: number;
	occurrence: Date | null;
	lease: Date;
}

/**
 * Record a dispatched occurrence. Given `tx`, it runs inside the transaction that creates the request: a task gone by
 * then rolls that request back instead of leaving it to run without its task. Without `tx` it links a request that
 * already committed (the idempotent recovery path), which a deleted task simply no longer needs.
 */
export async function recordTaskDispatch(id: string, commandRequestId: string, manual = false, claim?: ScheduledTaskClaim, tx?: Prisma.TransactionClient) {
	if (!tx) return prisma.$transaction(db => recordDispatch(db, id, commandRequestId, manual, claim, false));
	return recordDispatch(tx, id, commandRequestId, manual, claim, true);
}

async function recordDispatch(tx: Prisma.TransactionClient, id: string, commandRequestId: string, manual: boolean, claim: ScheduledTaskClaim | undefined, creating: boolean) {
	const task = await tx.scheduledTask.findUnique({
		where: { id },
		select: { cronExpression: true, scheduleType: true },
	});
	if (!task) {
		if (creating) throw new ScheduledTaskDispatchChangedError(id, "deleted");
		return null;
	}
	const dispatchedAt = new Date();
	const recorded = await tx.scheduledTaskRun.createMany({
		data: { scheduledTaskId: id, commandRequestId, manual, dispatchedAt },
		skipDuplicates: true,
	});
	if (recorded.count) {
		await tx.scheduledTask.update({
			where: { id },
			data: {
				lastRunAt: dispatchedAt,
				lastResult: t(manual ? "backend.scheduled-task.manualRetryDispatched" : "backend.scheduled-task.dispatched", { id: commandRequestId }),
				runCount: { increment: 1 },
			},
		});
	}
	// A predecessor may have linked the request after losing the lease. Only
	// the current holder advances the occurrence, even if it was already linked.
	if (!manual && claim) {
		await tx.scheduledTask.updateMany({
			where: { id, status: "ACTIVE", nextRunAt: claim.lease, claimedOccurrenceAt: claim.occurrence, definitionVersion: claim.definitionVersion },
			data: {
				claimedOccurrenceAt: null,
				nextRunAt: task.scheduleType === "ONCE" ? null : computeNextRun(task.cronExpression),
				...(task.scheduleType === "ONCE" ? { status: "DISABLED" as const } : {}),
			},
		});
	}
	return tx.scheduledTaskRun.findUniqueOrThrow({ where: { commandRequestId } });
}

const TERMINAL_COMMAND_STATUSES = new Set(["COMPLETED", "FAILED", "REJECTED", "CANCELLED"]);

export async function reconcileScheduledTaskRuns(limit = 500, signal?: AbortSignal) {
	// Only runs whose request has finished: reading the oldest DISPATCHED
	// first let 500 requests waiting for approval hide every finished one.
	const pendingRuns = await prisma.scheduledTaskRun.findMany({
		where: { status: "DISPATCHED", commandRequest: { status: { in: [...TERMINAL_COMMAND_STATUSES] as CommandRequestStatus[] } } },
		orderBy: { dispatchedAt: "asc" },
		take: limit,
		include: {
			commandRequest: { select: { status: true } },
			scheduledTask: { select: { name: true, createdById: true, teamId: true } },
		},
	});
	let reconciled = 0;
	for (const run of pendingRuns) {
		signal?.throwIfAborted();
		const status = run.commandRequest.status;
		if (!TERMINAL_COMMAND_STATUSES.has(status)) continue;
		const failed = status !== "COMPLETED";
		const result = failed
			? `Execution failed: command request ${run.commandRequestId} ended as ${status}`
			: `Completed command request ${run.commandRequestId}`;
		const completedAt = new Date();
		// The run's outcome and the task's summary commit together: written
		// one after the other, a failed summary left the run finished and out
		// of this DISPATCHED scan for good, the task saying "awaiting result".
		let claimed: boolean;
		try {
			claimed = await prisma.$transaction(async (tx) => {
				const won = await tx.scheduledTaskRun.updateMany({
					where: { id: run.id, status: "DISPATCHED" },
					data: { status, result, completedAt },
				});
				if (won.count === 0) return false;
				await tx.scheduledTask.updateMany({
					where: {
						id: run.scheduledTaskId,
						OR: [{ lastRunAt: null }, { lastRunAt: { lte: run.dispatchedAt } }],
					},
					data: { lastResult: result },
				});
				return true;
			});
		} catch (error) {
			// Rolled back: the run stays DISPATCHED and the next pass retries it.
			taskLogger.warn("scheduled run outcome could not be recorded; retrying next pass", {
				runId: run.id,
				error: error instanceof Error ? error.message : String(error),
			});
			continue;
		}
		if (!claimed) continue;
		if (failed && run.scheduledTask.createdById) {
			const previous = await prisma.scheduledTaskRun.findFirst({
				where: {
					scheduledTaskId: run.scheduledTaskId,
					dispatchedAt: { lt: run.dispatchedAt },
					completedAt: { not: null },
					// An expired, never-approved request is not a run that failed.
					status: { not: SUPERSEDED_RUN_STATUS },
				},
				orderBy: { dispatchedAt: "desc" },
				select: { status: true },
			});
			if (previous && previous.status !== "COMPLETED") {
				notifyTaskConsecutiveFailed(
					run.scheduledTask.createdById,
					run.scheduledTask.name,
					2,
					result.slice(0, 200),
					run.scheduledTask.teamId,
				).catch((err) => taskLogger.warn("notifyTaskConsecutiveFailed failed", { error: err instanceof Error ? err.message : String(err) }));
			}
		}
		reconciled += 1;
	}
	return { inspected: pendingRuns.length, reconciled };
}

/**
 * Structured outcome for {@link recordTaskRun}. The human-readable `result`
 * string is localised and must never be parsed back to detect failure — the
 * old `startsWith("Execution failed")` checks silently stopped matching the
 * moment the copy changed language or wording.
 */
export type ScheduledTaskRunOutcome = "completed" | "failed" | "skipped";

/**
 * Whether the previous *recorded* run of a task failed, from the structured
 * ScheduledTaskRun.status column (the same source reconcile uses). Returns
 * false when no run row exists — a task that only ever failed at dispatch
 * (no CommandRequest → no run row) cannot have "two consecutive" failures.
 */
async function wasPreviousRunFailed(taskId: string): Promise<boolean> {
	const previous = await prisma.scheduledTaskRun.findFirst({
		where: { scheduledTaskId: taskId, completedAt: { not: null }, status: { not: SUPERSEDED_RUN_STATUS } },
		orderBy: { dispatchedAt: "desc" },
		select: { status: true },
	});
	if (!previous) return false;
	return previous.status !== "COMPLETED";
}

export async function recordTaskRun(
	id: string,
	result: string,
	outcome: ScheduledTaskRunOutcome = "completed",
	expected?: { nextRunAt: Date | null; claimedOccurrenceAt: Date | null; definitionVersion?: number },
) {
	const task = await prisma.scheduledTask.findUnique({
		where: { id },
		select: { name: true, cronExpression: true, scheduleType: true, runCount: true, createdById: true, teamId: true },
	});
	if (!task) return;

	const data = {
		lastRunAt: new Date(),
		lastResult: result,
		runCount: { increment: 1 },
		claimedOccurrenceAt: null,
		nextRunAt: task.scheduleType === "ONCE" ? null : computeNextRun(task.cronExpression),
		...(task.scheduleType === "ONCE" ? { status: "DISABLED" as const } : {}),
	};
	const recorded = expected
		? await prisma.scheduledTask.updateMany({ where: { id, status: "ACTIVE", ...expected }, data })
		: await prisma.scheduledTask.update({ where: { id }, data });
	if ("count" in recorded && !recorded.count) return;
	// Detect consecutive failures and notify the creator. Failure comes from
	// the structured `outcome` (current run) + ScheduledTaskRun.status
	// (previous run) — not from parsing the localised result string.
	if (outcome === "failed" && task.createdById) {
		const prevWasFailure = await wasPreviousRunFailed(id);
		if (prevWasFailure) {
			// At least 2 consecutive failures (current + previous) — fire alert
			notifyTaskConsecutiveFailed(task.createdById, task.name, 2, result.slice(0, 200), task.teamId).catch((err) => { taskLogger.warn("notifyTaskConsecutiveFailed failed", { error: err instanceof Error ? err.message : String(err) }); });
		}
	}

	return recorded;
}
