import { DISPATCH_EVIDENCE_SELECT, targetMayHaveRun } from "@/lib/command/dispatch-evidence";
import { commandRequestTitle } from "@/lib/command/schema";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { rollbackCommandKey } from "./command-keys";
import { resolveDeploymentSelfApproval, submitDeploymentCommand, type DeploymentApprovalOptions } from "./command-submission";
import { recoverUnlinkedRollback, refreshDeploymentRollbackStatuses, resolveRollbackRunStatus } from "./run-reconciliation";
import { getDeploymentRunForSession, loadDeploymentServersInScope, withVisibleDeploymentTargets, type SessionScope } from "./run-scope";

const ACTIVE_ROLLBACK_STATUSES = new Set(["PENDING", "APPROVED", "RUNNING"]);

/**
 * A run can be rolled back once its command ran. Operation-task retention later
 * deletes old commands and the link is cleared (SetNull); a run that already
 * settled COMPLETED got that status only from its command, so it stays
 * rollbackable. A FAILED run without its command remains refused: that is also
 * how a run whose command was never created is settled.
 */
export function canRollbackSourceCommand(command: { status: string } | null, runStatus?: string | null) {
  if (command) return command.status === "COMPLETED" || command.status === "FAILED";
  return runStatus === "COMPLETED";
}

/**
 * The snapshot servers a rollback may run on: only those where the deployment can actually have run. A deployment
 * whose command failed partway (refused on one server before dispatch, a halted canary or rollout, a revoked grant)
 * never touched some of its targets, and rolling back there runs the undo of something that never happened, on a
 * server that may hold an unrelated installation. Per-target dispatch evidence decides (see targetMayHaveRun).
 * A run whose command retention has deleted is rollbackable only when it settled COMPLETED, and a completed command
 * completed on every target; operation-task retention keeps the command of a FAILED run, whose targets are the only
 * record of where it ran.
 */
async function rollbackTargetServerIds(
  sourceRun: { status: string; commandRequestId: string | null },
  snapshotServerIds: string[],
): Promise<string[]> {
  if (!sourceRun.commandRequestId) return sourceRun.status === "COMPLETED" ? snapshotServerIds : [];
  const targets = await prisma.commandTarget.findMany({
    where: { commandRequestId: sourceRun.commandRequestId },
    select: DISPATCH_EVIDENCE_SELECT,
  });
  const ran = new Set(targets.filter(targetMayHaveRun).map((target) => target.serverId));
  return snapshotServerIds.filter((serverId) => ran.has(serverId));
}

export async function createDeploymentRollbackRun(
  input: { sourceRunId: string; requesterId: string; reason?: string; approval?: DeploymentApprovalOptions },
  session: SessionScope,
) {
  const sourceRun = await getDeploymentRunForSession(input.sourceRunId, session);
  if (!sourceRun) throw new NotFoundError(t("backend.deployment.deploymentRunNotFound"));
  if (!canRollbackSourceCommand(sourceRun.commandRequest, sourceRun.status)) {
    throw new ValidationError(t("backend.deployment.rollbackRequiresExecutedRun"));
  }
  const snapshot = sourceRun.snapshot;
  if (!snapshot) throw new NotFoundError(t("backend.deployment.thisDeploymentHasNoSnapshotAvailableForRollback"));
  if (!snapshot.rollbackCommand?.trim()) throw new ValidationError(t("backend.deployment.thisDeploymentSnapshotHasNoRollbackCommand"));
  // Only the servers the deployment can have run on; none at all means there is nothing to roll back.
  const rollbackServerIds = await rollbackTargetServerIds(
    { status: sourceRun.status, commandRequestId: sourceRun.commandRequestId ?? null },
    Array.isArray(snapshot.serverIds) ? snapshot.serverIds : [],
  );
  if (rollbackServerIds.length === 0) throw new ValidationError(t("backend.deployment.rollbackRequiresExecutedRun"));
  // The snapshot froze raw server ids at launch time. Re-check visibility (not
  // availability — a rollback is exactly what you run when a target is sick) so
  // a server that has since moved to another customer cannot be commanded through an old
  // run.
  await loadDeploymentServersInScope(rollbackServerIds, session);

  // Serialize concurrent rollback POSTs for the same source run.
  const releaseLock = await acquireAdvisoryLock("deployment-rollback", sourceRun.id);
  try {
    const activeRollbacks = await prisma.deploymentRollbackRun.findMany({
      where: {
        sourceRunId: sourceRun.id,
        status: { in: [...ACTIVE_ROLLBACK_STATUSES] },
      },
      select: { id: true, createdBy: true, rollbackCommand: true, serverIds: true, status: true, errorMessage: true, completedAt: true, commandRequestId: true, commandRequest: { select: { status: true } } },
      orderBy: { createdAt: "desc" },
    });
    // A rollback's own status only catches up with its command when the list
    // is read: a rollback whose command had finished still blocked a new one
    // until someone reloaded the page. Settle it from the command first.
    await refreshDeploymentRollbackStatuses(activeRollbacks.filter((active) => active.commandRequestId));
    for (const active of activeRollbacks) {
      // We hold the per-run lock, so no request is still creating this
      // rollback's command: an unlinked one was interrupted. Resolve it from
      // its command key instead of letting it block every future rollback.
      const status = active.commandRequestId ? resolveRollbackRunStatus(active).status : (await recoverUnlinkedRollback(active, sourceRun.teamId)).status;
      if (ACTIVE_ROLLBACK_STATUSES.has(status)) {
        throw new ConflictError(t("backend.deployment.aRollbackTaskIsAlreadyInProgressPlease"));
      }
    }

    const reason = input.reason?.trim() || `Rollback: ${snapshot.templateName}`;
    const rollbackTeamId = sourceRun.teamId ?? null;
    // Refused before the rollback is recorded (see the launch): a refusal is not a failed rollback attempt.
    await resolveDeploymentSelfApproval({ command: snapshot.rollbackCommand, serverIds: rollbackServerIds }, session, input.approval, "DEPLOYMENT_ROLLBACK");
    const rollback = await prisma.deploymentRollbackRun.create({
      data: {
        sourceRunId: sourceRun.id,
        snapshotId: snapshot.id,
        rollbackCommand: snapshot.rollbackCommand,
        serverIds: rollbackServerIds,
        reason,
        createdBy: input.requesterId,
        status: "PENDING",
      },
    });

    try {
      // Propagate parent DeploymentRun.teamId onto the CommandRequest (system path, no session).
      // The request is the rollback starter's; its text stays the deployment author's
      // (resolveCommandBodyOwners keeps it from a starter who may not read it).
      const command = await submitDeploymentCommand({
        title: commandRequestTitle("Rollback deployment: ", snapshot.templateName),
        command: snapshot.rollbackCommand,
        reason,
        submissionMode: "assistant",
        requesterId: input.requesterId,
        serverIds: rollbackServerIds,
        teamId: rollbackTeamId,
        // Stable link from the rollback to its command: recovery finds the
        // command by this key if the link below is never written.
        idempotencyKey: rollbackCommandKey(rollback.id),
        // An emergency rollback by someone who may approve their own requests starts at once.
      }, session, undefined, input.approval, "DEPLOYMENT_ROLLBACK");

      const saved = await prisma.deploymentRollbackRun.update({
        where: { id: rollback.id, commandRequestId: null, sourceRun: { teamId: rollbackTeamId } },
        data: {
          commandRequestId: command.id,
          status: command.status === "PENDING_APPROVAL" ? "PENDING" : "RUNNING",
        },
        include: { commandRequest: { select: { status: true } }, snapshot: true },
      });
      const [visible] = await withVisibleDeploymentTargets([{ ...saved, teamId: rollbackTeamId }], session);
      return { ...saved, serverIds: visible!.serverIds, snapshot: visible!.snapshot };
    } catch (error) {
      // The command may exist although this call failed (created, then the
      // link failed). Marking the rollback FAILED would then allow a second
      // rollback to run the same command again: link it if it exists, retire
      // it only if it was never created. If even that fails the row stays
      // PENDING and the next rollback request recovers it under the lock.
      const errMsg = error instanceof Error ? error.message : String(error);
      await recoverUnlinkedRollback(rollback, rollbackTeamId, errMsg).catch(recoveryError => {
        if (recoveryError instanceof ConflictError) throw recoveryError;
        // A transient bookkeeping failure can be recovered by the next request.
      });
      throw error;
    }
  } finally {
    await releaseLock();
  }
}
