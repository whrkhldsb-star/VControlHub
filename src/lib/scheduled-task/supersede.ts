/**
 * One open approval per schedule.
 *
 * A task that needs approval for every run files a command request per occurrence. Left alone they pile up: a task
 * on a five-minute schedule put 288 identical requests a day into the approval queue, and approving an old one ran
 * the command long after the moment it was scheduled for, next to the newer ones.
 *
 * So when a newer occurrence is filed, the still-unapproved requests of earlier occurrences expire in the same
 * transaction, and an occurrence is skipped altogether while the previous run of the schedule is approved or
 * running. A reviewer who opens an expired request is told it was superseded instead of being allowed to run it.
 *
 * Kept free of the command service on purpose: both it and the scheduled-task worker call in here.
 */
import type { CommandRequestStatus, Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";

/** `ScheduledTaskRun.status` of a run whose request expired unapproved. Neither a success nor a failure. */
export const SUPERSEDED_RUN_STATUS = "SUPERSEDED";

/** A run of the schedule that has been approved and has not finished. */
const IN_FLIGHT_COMMAND_STATUSES: CommandRequestStatus[] = ["APPROVED", "RUNNING", "CANCELLING"];

/**
 * Expire one request that is still waiting for approval. Compare-and-swap on the status, so a reviewer approving at
 * the same moment either wins (nothing expires) or finds the request gone. Returns whether this call expired it.
 */
export async function expireSupersededScheduledRequest(
	tx: Prisma.TransactionClient,
	commandRequestId: string,
	now: Date = new Date(),
): Promise<boolean> {
	const claimed = await tx.commandRequest.updateMany({
		where: { id: commandRequestId, status: "PENDING_APPROVAL" },
		data: { status: "CANCELLED", workerId: null, workerHeartbeatAt: null },
	});
	if (claimed.count === 0) return false;
	const message = t("backend.scheduled-task.requestSuperseded");
	await tx.commandTarget.updateMany({
		where: { commandRequestId, status: "PENDING_APPROVAL" },
		data: { status: "CANCELLED", stderr: message, exitCode: 130, finishedAt: now },
	});
	await tx.executionLog.create({ data: { commandRequestId, serverId: null, summary: message } });
	// Settled here, not by the reconcile pass: that would record it as a failed run and count it towards the
	// "failed twice in a row" notification.
	await tx.scheduledTaskRun.updateMany({
		where: { commandRequestId, status: "DISPATCHED" },
		data: { status: SUPERSEDED_RUN_STATUS, result: message, completedAt: now },
	});
	return true;
}

/**
 * In the transaction that files a new occurrence's request: expire the unapproved requests of the schedule's earlier
 * occurrences. Manual "run now" requests are someone's explicit ask and are left alone. Returns the expired ids.
 */
export async function supersedePendingScheduledRequests(
	tx: Prisma.TransactionClient,
	scheduledTaskId: string,
	keepCommandRequestId: string,
	now: Date = new Date(),
): Promise<string[]> {
	// A client without run history to read (a partial double) has nothing to supersede.
	if (typeof tx.scheduledTaskRun?.findMany !== "function") return [];
	const stale = await tx.scheduledTaskRun.findMany({
		where: {
			scheduledTaskId,
			manual: false,
			status: "DISPATCHED",
			commandRequestId: { not: keepCommandRequestId },
			commandRequest: { status: "PENDING_APPROVAL" },
		},
		select: { commandRequestId: true },
		orderBy: { dispatchedAt: "asc" },
		take: 100,
	});
	const expired: string[] = [];
	for (const run of Array.isArray(stale) ? stale : []) {
		if (await expireSupersededScheduledRequest(tx, run.commandRequestId, now)) expired.push(run.commandRequestId);
	}
	return expired;
}

/** The schedule's own run that is approved or executing right now, if any (its next occurrence waits for it). */
export async function findInFlightScheduledRun(scheduledTaskId: string): Promise<{ commandRequestId: string } | null> {
	if (typeof prisma.scheduledTaskRun?.findFirst !== "function") return null;
	return prisma.scheduledTaskRun.findFirst({
		where: {
			scheduledTaskId,
			manual: false,
			status: "DISPATCHED",
			commandRequest: { status: { in: IN_FLIGHT_COMMAND_STATUSES } },
		},
		select: { commandRequestId: true },
		orderBy: { dispatchedAt: "desc" },
	});
}

export type ScheduledRequestStanding =
	/** Not a schedule's occurrence, or the newest one: may be reviewed. */
	| { state: "current" }
	/** Already expired, or a newer occurrence of the schedule exists: must not be approved. */
	| { state: "superseded"; scheduledTaskId: string; expire: boolean };

/**
 * Whether a schedule's request may still be approved. The worker expires older requests when it files a newer one;
 * this is the reviewer-side check of the same rule, for the moment in between and for rows from before it existed.
 */
export async function scheduledRequestStanding(commandRequestId: string): Promise<ScheduledRequestStanding> {
	if (typeof prisma.scheduledTaskRun?.findUnique !== "function") return { state: "current" };
	const run = await prisma.scheduledTaskRun.findUnique({
		where: { commandRequestId },
		select: { scheduledTaskId: true, manual: true, dispatchedAt: true, status: true },
	});
	if (!run || run.manual) return { state: "current" };
	if (run.status === SUPERSEDED_RUN_STATUS) return { state: "superseded", scheduledTaskId: run.scheduledTaskId, expire: false };
	const newer = await prisma.scheduledTaskRun.findFirst({
		where: { scheduledTaskId: run.scheduledTaskId, manual: false, dispatchedAt: { gt: run.dispatchedAt } },
		select: { id: true },
	});
	return newer ? { state: "superseded", scheduledTaskId: run.scheduledTaskId, expire: true } : { state: "current" };
}
