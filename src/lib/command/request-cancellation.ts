import { sessionHasPermission } from "@/lib/auth/authorization";
import { commandRequestTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { BusinessError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { publishOperationTasksUpdated } from "@/lib/ws/operation-task-events";
import { maskOutputAtRestFor } from "./output-masker-settings";
import type { CommandSessionScope } from "./request-submission";
import { cancelActiveCommandChild } from "./service-execution";

export async function cancelCommandRequest(input: {
  commandRequestId: string;
  actorId: string;
  reason?: string;
  session?: CommandSessionScope | null;
}) {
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

  const { stderr } = await maskOutputAtRestFor({ stdout: null, stderr: `Command cancellation requested.${reason ? ` Reason: ${reason}` : ""}` });
  await prisma.$transaction(async tx => {
    // CAS claim FIRST so a concurrent finalize/recovery that already moved the
    // request to COMPLETED/FAILED/CANCELLED does not get SIGTERM while history
    // stays terminal (kill only after we own the cancel transition).
    const claimed = await tx.commandRequest.updateMany({
      where: {
        id: commandRequestId,
        status: request.status,
        ...(input.session ? commandRequestTeamWhere(input.session) : {}),
      },
      data: request.status === "RUNNING"
        ? { status: "CANCELLING" }
        : { status: "CANCELLED", workerId: null, workerHeartbeatAt: null },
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
  await prisma.executionLog.create({
    data: {
      commandRequestId,
      serverId: null,
      summary: `Command cancellation requested by ${input.actorId}; signalled ${killedCount} local transports; awaiting executor acknowledgement for running targets.`,
    },
  });

  const updated = await prisma.commandRequest.findUniqueOrThrow({ where: { id: commandRequestId }, select: { id: true, status: true } });
  publishOperationTasksUpdated({
    source: "command",
    teamId: request.teamId,
    ownerUserId: request.requesterId,
  });
  if (updated.status === "CANCELLED") {
    await import("@/lib/ai/hosted-outcome")
      .then(({ projectCommandOutcomeToHostedAction }) => projectCommandOutcomeToHostedAction(commandRequestId))
      .catch(() => undefined);
  }
  return updated;
}
