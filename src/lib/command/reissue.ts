import type { CommandCancellationSource, CommandRequestStatus } from "@prisma/client";
import { prisma } from "@/lib/db";

const TERMINAL_STATUSES: ReadonlySet<CommandRequestStatus> = new Set(["COMPLETED", "FAILED", "REJECTED", "CANCELLED"]);

/**
 * Why the operation of a command request must not be issued again by a producer that retries on its own:
 * - `active`: the request is missing or not terminal, so it may still run;
 * - `completed`: it completed;
 * - `outcome_unknown`: a target never confirmed that its remote process stopped (or never settled);
 * - `completed_on_target`: it completed on at least one target, so issuing it again repeats that work;
 * - `rejected`: a reviewer rejected it;
 * - `cancelled`: a person cancelled it, or nothing recorded who did.
 */
export type CommandReissueRefusal = "active" | "completed" | "outcome_unknown" | "completed_on_target" | "rejected" | "cancelled";

/** The request's status (null when it no longer exists) and the refusal, null when a new request may follow it. */
export type CommandReissue = { status: CommandRequestStatus | null; refusal: CommandReissueRefusal | null };

type ReissueEvidence = {
  status: CommandRequestStatus;
  cancellationSource: CommandCancellationSource | null;
  targets: Array<{ status: CommandRequestStatus; outcomeUnknown: boolean }>;
};

function refusalOf(request: ReissueEvidence | null): CommandReissueRefusal | null {
  if (!request || !TERMINAL_STATUSES.has(request.status)) return "active";
  if (request.status === "COMPLETED") return "completed";
  const { targets } = request;
  if (targets.some((target) => target.outcomeUnknown || !TERMINAL_STATUSES.has(target.status))) return "outcome_unknown";
  if (targets.some((target) => target.status === "COMPLETED")) return "completed_on_target";
  if (request.status === "REJECTED" || targets.some((target) => target.status === "REJECTED")) return "rejected";
  // A person's cancellation stops automatic reissue however the request ended: a target that failed before the stop
  // reached it does not turn the person's decision into an ordinary failure.
  if (request.cancellationSource === "OPERATOR") return "cancelled";
  const cancelled = request.status === "CANCELLED" || targets.some((target) => target.status === "CANCELLED");
  // Only the caller's own deadline makes a cancellation a clean end. Its winner is committed with the status, so a
  // crash or a failed journal write after the cancellation cannot change this answer.
  if (cancelled && request.cancellationSource !== "TIMEOUT") return "cancelled";
  return null;
}

/**
 * Whether a new request may repeat this request's operation. Only a clean end qualifies: every target settled and
 * confirmed, none completed, nothing rejected, and no cancellation except one won by the caller's own deadline.
 */
export async function readCommandReissue(commandRequestId: string): Promise<CommandReissue> {
  const request = await prisma.commandRequest.findUnique({
    where: { id: commandRequestId },
    select: { status: true, cancellationSource: true, targets: { select: { status: true, outcomeUnknown: true } } },
  });
  return { status: request?.status ?? null, refusal: refusalOf(request) };
}
