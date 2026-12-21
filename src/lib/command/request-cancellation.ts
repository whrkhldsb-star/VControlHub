import type { CommandCancellationSource } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { commandRequestTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { BusinessError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { publishOperationTasksUpdated } from "@/lib/notification/operation-task-events";
import { reportCommandOutcome } from "./outcome-hooks";
import { maskOutputAtRestFor } from "./output-masker-settings";
import type { CommandSessionScope } from "./request-submission";
import { cancelActiveCommandChild } from "./service-execution";

const logger = createLogger("command-cancellation");

type CancelCommandInput = {
  commandRequestId: string;
  actorId: string;
  reason?: string;
} & (
  /** A person through a route: always the operator's cancellation. */
  | { session: CommandSessionScope; source?: never }
  /** A trusted caller without a session: the person it acts for (the default), or its own deadline. */
  | { session?: null; source?: CommandCancellationSource }
);

export async function cancelCommandRequest(input: CancelCommandInput) {
  const commandRequestId = input.commandRequestId.trim();
  if (!commandRequestId) {
    throw new ValidationError(t("backend.command.requestNotFound"));
  }

  const request = await prisma.commandRequest.findFirst({
    where: {
      id: commandRequestId,
      // Quarantine null-team requests: a team user must not cancel another
      // team's (or unassigned legacy) request. Only global managers see all.
      ...(input.session ? commandRequestTeamWhere(input.session) : {}),
    },
    include: { targets: { select: { id: true, status: true } } },
  });

  if (!request) {
    throw new NotFoundError(t("backend.command.requestNotFound"));
  }

  if (input.session) {
    const canCancelOthers =
      sessionHasPermission(input.session, "command:approve") ||
      sessionHasPermission(input.session, "team:manage");
    if (request.requesterId !== input.actorId && !canCancelOthers) {
      throw new BusinessError(t("backend.command.cannotCancelOthers"));
    }
    // A member who may submit but not execute commands could not take back a request nobody had approved yet:
    // they may withdraw their own while it waits; stopping one that runs stays with those who execute.
    if (!sessionHasPermission(input.session, "command:execute")
      && !(request.requesterId === input.actorId && request.status === "PENDING_APPROVAL")) {
      throw new BusinessError(t("backend.command.withdrawOnlyPending"));
    }
  }

  if (request.status === "CANCELLING") return { id: request.id, status: request.status };
  if (!["PENDING_APPROVAL", "APPROVED", "RUNNING"].includes(request.status)) {
    throw new BusinessError(t("backend.command.cannotCancelEnded"));
  }

  const cancellableTargetIds = request.targets
    .filter((target) => ["PENDING_APPROVAL", "APPROVED", "RUNNING"].includes(target.status))
    .map((target) => target.id);
  const now = new Date();
  const reason = input.reason?.trim();
  // Checked at run time too: a call that carries a session is a person's, whatever else it says.
  const source: CommandCancellationSource = input.session ? "OPERATOR" : input.source ?? "OPERATOR";

  const { stderr } = await maskOutputAtRestFor({ stdout: null, stderr: `Command cancellation requested.${reason ? ` Reason: ${reason}` : ""}` });
  await prisma.$transaction(async tx => {
    // CAS claim FIRST so a concurrent finalize/recovery that already moved the
    // request to COMPLETED/FAILED/CANCELLED does not get SIGTERM while history
    // stays terminal (kill only after we own the cancel transition). Only the
    // winner records who cancelled, in the same commit as the status.
    const claimed = await tx.commandRequest.updateMany({
      where: {
        id: commandRequestId,
        status: request.status,
        ...(input.session ? commandRequestTeamWhere(input.session) : {}),
      },
      data: request.status === "RUNNING"
        ? { status: "CANCELLING", cancellationSource: source }
        : { status: "CANCELLED", cancellationSource: source, workerId: null, workerHeartbeatAt: null },
    });
    if (claimed.count === 0) {
      throw new BusinessError(t("backend.command.cannotCancelEnded"));
    }

    await tx.commandTarget.updateMany({
      where: {
        commandRequestId,
        status: { in: ["PENDING_APPROVAL", "APPROVED"] },
      },
      data: {
        status: "CANCELLED",
        stderr,
        exitCode: 130,
        finishedAt: now,
      },
    });
    if (request.status === "RUNNING") {
      await tx.commandTarget.updateMany({
        where: { commandRequestId, status: "RUNNING" },
        data: { status: "CANCELLING", stderr },
      });
    } else {
      // Older enqueue failures could restore APPROVED on the parent while
      // leaving a target RUNNING. Its transport outcome cannot be confirmed.
      await tx.commandTarget.updateMany({
        where: { commandRequestId, status: { in: ["RUNNING", "CANCELLING"] } },
        data: { status: "FAILED", outcomeUnknown: true, stderr, exitCode: 255, finishedAt: now },
      });
    }
  });
  const killedCount = cancellableTargetIds.reduce(
    (count, targetId) => count + (cancelActiveCommandChild(targetId) ? 1 : 0),
    0,
  );
  // The journal, for people. Nothing decides from it: who cancelled is the source committed with the status. So a
  // failed write does not undo the answer: the caller still learns the cancellation took, and its audit entry,
  // the task centre refresh and the outcome report below still happen.
  try {
    await prisma.executionLog.create({
      data: {
        commandRequestId,
        serverId: null,
        summary: `Command cancellation requested by ${input.actorId}; signalled ${killedCount} local transports; awaiting executor acknowledgement for running targets.`,
      },
    });
  } catch (error) {
    logger.error("Committed command cancellation left no journal line", error, { commandRequestId });
  }

  const updated = await prisma.commandRequest.findUniqueOrThrow({ where: { id: commandRequestId }, select: { id: true, status: true } });
  publishOperationTasksUpdated({
    source: "command",
    teamId: request.teamId,
    ownerUserId: request.requesterId,
  });
  if (updated.status === "CANCELLED") {
    await reportCommandOutcome(commandRequestId);
  }
  return updated;
}
