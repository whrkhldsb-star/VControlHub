import type { Prisma } from "@prisma/client";
import { assertReviewedEndpoints, hostedEndpointChangedError, parseEndpointFingerprints } from "@/lib/command";

type ScheduleEndpoints = { serverIds: string[]; source?: string; approvalRequired?: boolean; expectedEndpointFingerprints?: unknown };

/**
 * The endpoints an AI definition was approved for: the card's ordered fingerprints, which every AI definition saved
 * since 2026-12-03 keeps. An unattended AI definition without them (saved earlier, or brought in by any other path)
 * has no standing approval for any endpoint, so every dispatch refuses it with the error that asks for a new plan.
 * This stays as a rule, not a fallback: nothing can freeze endpoints that nobody reviewed.
 */
export function reviewedScheduleEndpoints(task: ScheduleEndpoints): string[] | null {
  if (task.expectedEndpointFingerprints == null && !(task.source === "AI" && task.approvalRequired === false)) return null;
  const frozen = parseEndpointFingerprints(task.expectedEndpointFingerprints);
  if (!frozen || !task.serverIds.length || new Set(task.serverIds).size !== task.serverIds.length || frozen.length !== task.serverIds.length) throw hostedEndpointChangedError();
  return frozen;
}

export async function lockScheduledEndpoints(tx: Prisma.TransactionClient, task: ScheduleEndpoints) {
  const frozen = reviewedScheduleEndpoints(task);
  if (frozen) await assertReviewedEndpoints(tx, task.serverIds, frozen);
  return Boolean(frozen);
}

/**
 * What the worker built one occurrence's command from, and the claim it holds on that occurrence. The claim writes
 * `revision` as the task's `updatedAt`, so any save after the claim moves it.
 */
export type ScheduledDispatchExpectation = {
  taskId: string;
  occurrence: Date | null;
  lease: Date;
  revision: Date;
  definitionVersion?: number;
  command: string;
  serverIds: string[];
  approvalRequired: boolean;
  createdById: string | null;
  teamId: string | null;
  expectedOperatingSystem: string | null;
  expectedEndpointFingerprints?: unknown;
};

/** The task was deleted, paused, edited or claimed again after this worker claimed the occurrence. */
export class ScheduledTaskDispatchChangedError extends Error {
  constructor(readonly taskId: string, readonly reason: string) {
    super(`Scheduled task ${taskId} changed before its occurrence was dispatched (${reason})`);
    this.name = "ScheduledTaskDispatchChangedError";
  }
}

function sameInstant(a: Date | null, b: Date | null) {
  return (a?.getTime() ?? null) === (b?.getTime() ?? null);
}

function sameServerIds(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/**
 * Runs inside the transaction that creates the occurrence's command, before the request row is inserted. The task
 * row is locked (`SELECT ... FOR UPDATE`): an edit, pause or delete either committed before this read and is seen
 * here, or waits for this transaction and then finds the row changed. Anything other than the definition this command
 * was built from, still claimed by this worker, throws and rolls the whole transaction back. No executable request
 * outlives a deleted task, and none runs unattended after its task was switched to need approval.
 *
 * Returns the locked row's approval setting: the request's approval is decided from it, not from the copy the worker
 * read before claiming.
 */
export async function lockScheduledTaskForDispatch(tx: Prisma.TransactionClient, expected: ScheduledDispatchExpectation) {
  await tx.$queryRaw`SELECT id FROM scheduled_tasks WHERE id = ${expected.taskId} FOR UPDATE`;
  const live = await tx.scheduledTask.findUnique({
    where: { id: expected.taskId },
    select: {
      definitionVersion: true, status: true, nextRunAt: true, claimedOccurrenceAt: true, updatedAt: true, command: true, serverIds: true,
      approvalRequired: true, createdById: true, teamId: true, expectedOperatingSystem: true, source: true, expectedEndpointFingerprints: true,
    },
  });
  const changed = (reason: string) => new ScheduledTaskDispatchChangedError(expected.taskId, reason);
  if (!live) throw changed("deleted");
  if (live.status !== "ACTIVE") throw changed(`status ${live.status}`);
  if (!sameInstant(live.nextRunAt, expected.lease) || !sameInstant(live.claimedOccurrenceAt, expected.occurrence)) throw changed("claim");
  if (live.updatedAt.getTime() !== expected.revision.getTime()) throw changed("revision");
  if (expected.definitionVersion !== undefined && live.definitionVersion !== expected.definitionVersion) throw changed("definition");
  if (live.approvalRequired !== expected.approvalRequired) throw changed("approval");
  if (
    live.command !== expected.command ||
    live.createdById !== expected.createdById ||
    live.teamId !== expected.teamId ||
    (live.expectedOperatingSystem ?? null) !== (expected.expectedOperatingSystem ?? null) ||
    JSON.stringify(live.expectedEndpointFingerprints ?? null) !== JSON.stringify(expected.expectedEndpointFingerprints ?? null) ||
    !sameServerIds(live.serverIds, expected.serverIds)
  ) {
    throw changed("definition");
  }
  const reviewed = await lockScheduledEndpoints(tx, live);
  return { approvalRequired: live.approvalRequired, ...(live.source === "AI" && { aiSchedule: true }), ...(reviewed && { recordEndpointReceipts: true }) };
}
