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
 */
import type { CommandRequestStatus, Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { expireSupersededScheduledRequest } from "@/lib/command";

/** A run of the schedule that has been approved and has not finished. */
const IN_FLIGHT_COMMAND_STATUSES: CommandRequestStatus[] = ["APPROVED", "RUNNING", "CANCELLING"];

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
