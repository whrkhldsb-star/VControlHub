import type { Prisma } from "@prisma/client";

import { assertRequesterMayExecuteCommand } from "@/lib/auth/command-execution-authz";
import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { agentDispatchDenialText } from "@/lib/ssh/agent-dispatch-denial";
import { resolvePinnedCustomerSshHost } from "@/lib/ssh/client";
import { decryptServerPassword, decryptStoredSshKey } from "@/lib/ssh/ssh-key-crypto";
import { executeCommandWithAgent } from "../agent-dispatch";
import { approvalReceiptId } from "../approval-identity";
import { CommandCancellationStateUnknownError, monitorCommandCancellation } from "../cancellation";
import { commandLog } from "../execution-log-messages";
import { followLiveOutput } from "../live-output";
import { maskOutputAtRestFor } from "../output-masker-settings";
import { PLATFORM_NOTICE } from "../platform-notices";
import { windowsAgentCommand } from "../powershell-script";
import { executeCommandOverSsh, getCommandRuntimeConfigValues } from "../service-ssh";
import type { SshExecutionResult } from "../ssh-executor";
import {
  COMMAND_WORKER_ID,
  lockDispatchParent,
  reservationFence,
  TERMINAL_REQUEST_STATUSES,
  TERMINAL_TARGET_STATUSES,
  writeExecutionLog,
  writeReservation,
} from "./dispatch-state";
import type { TargetExecutionRow } from "./reservations";

/**
 * CAS-fail one target with a client-facing summary. Only transitions
 * still-queued/running statuses to FAILED (a concurrent CANCELLED/COMPLETED
 * wins), masks stderr at rest when enabled, mirrors the summary into the
 * execution log when the CAS matched, and always yields `false`.
 */
async function settleFailedTarget(
  commandRequestId: string,
  target: TargetExecutionRow,
  summary: string,
  epoch?: number,
  revoked = false,
): Promise<false> {
  const masked = await maskOutputAtRestFor({ stdout: null, stderr: summary });
  const settle = async (db: Prisma.TransactionClient) => {
    if (revoked || epoch !== undefined) await lockDispatchParent(db, commandRequestId);
    const failed = await db.commandTarget.updateMany({
      where: { id: target.id, ...reservationFence(target, epoch), status: { in: ["RUNNING", "CANCELLING", "APPROVED", "PENDING_APPROVAL"] } },
      data: { status: "FAILED", ...(revoked && { skipReason: "AUTHORIZATION_REVOKED" }), stdout: null, stderr: masked.stderr, exitCode: 255, finishedAt: new Date() },
    });
    if (failed.count && revoked) {
      const now = new Date();
      const won = await db.commandRequest.updateMany({ where: { id: commandRequestId, executionEpoch: epoch }, data: { haltReason: "AUTHORIZATION_REVOKED", haltedAt: now } });
      if (!won.count) throw new LeaseLostError(commandRequestId);
      await db.commandTarget.updateMany({ where: { commandRequestId, status: { in: ["APPROVED", "PENDING_APPROVAL"] } }, data: { status: "CANCELLED", skipReason: "AUTHORIZATION_REVOKED", finishedAt: now } });
    }
    return failed.count;
  };
  let won: number;
  try { won = revoked || epoch !== undefined ? await prisma.$transaction(settle) : await settle(prisma); }
  catch (error) {
    // A failed atomic halt cannot be downgraded by the caller's generic target-failure handler.
    if (revoked) throw new LeaseLostError(commandRequestId);
    throw error;
  }
  if (won) await writeExecutionLog({ data: { commandRequestId, serverId: target.server.id, summary: masked.stderr ?? "" } });
  return false;
}

async function prepareTargetDispatch(
  commandRequestId: string,
  target: TargetExecutionRow,
  lease?: AbortSignal,
  expectedEpoch?: number,
) {
  lease?.throwIfAborted();
  const fence = reservationFence(target, expectedEpoch);
  const failTarget = (id: string, row: TargetExecutionRow, message: string, revoked = false) => settleFailedTarget(id, row, message, expectedEpoch, revoked);
  // Cancel / recovery may have terminalized the target (or whole request)
  // after executeTargets loaded the snapshot but before SSH spawn. Skip
  // remote work entirely — late CAS alone still opens a network session.
  const live = await prisma.commandTarget.findUnique({
    where: { id: target.id },
    select: {
      id: true,
      status: true,
      commandRequest: {
        select: {
          status: true,
          executionEpoch: true,
          requesterId: true,
          teamId: true,
          origin: true, policyEvidence: true, riskLevel: true,
          // A request someone approved runs on that decision, not on the requester's own execute permission.
          approvals: { where: { approved: true }, select: { id: true }, take: 1 },
          executionLogs: { where: { id: { startsWith: "approval-" } }, select: { id: true }, take: 1 },
        },
      },
    },
  });
  if (
    !live ||
    TERMINAL_TARGET_STATUSES.has(live.status) ||
    TERMINAL_REQUEST_STATUSES.has(live.commandRequest.status)
  ) {
    await writeExecutionLog({
      data: {
        commandRequestId,
        serverId: target.server.id,
        summary: commandLog("requestsPage.log.terminal", { target: `${target.server.name} (${target.server.host}:${target.server.port})` }),
      },
    });
    return false;
  }

  if (
    expectedEpoch !== undefined &&
    typeof live.commandRequest.executionEpoch === "number" &&
    live.commandRequest.executionEpoch !== expectedEpoch
  ) {
    throw new LeaseLostError(commandRequestId);
  }

  if (live.status === "CANCELLING" || live.commandRequest.status === "CANCELLING") {
    await writeReservation(commandRequestId, expectedEpoch, {
      where: { id: target.id, ...fence, status: { in: ["RUNNING", "CANCELLING", "APPROVED", "PENDING_APPROVAL"] } },
      data: { status: "CANCELLED", exitCode: 130, stderr: "Cancelled before dispatch", finishedAt: new Date() },
    });
    return false;
  }

  const authorizeDispatch = () => assertRequesterMayExecuteCommand(
    live.commandRequest.requesterId, live.commandRequest.teamId, target.server.id,
    {
      requireExecutePermission: live.commandRequest.approvals.length === 0, origin: live.commandRequest.origin,
      policyEvidence: live.commandRequest.policyEvidence, riskLevel: live.commandRequest.riskLevel,
    },
  );
  const authorization = await authorizeDispatch();
  if (!authorization.ok) {
    return failTarget(commandRequestId, target, agentDispatchDenialText(authorization.reason), true);
  }

  // Removing an approver can cascade the approval row. The endpoint receipt still fences dispatch.
  const hasEndpointReceipt = Boolean(live.commandRequest.executionLogs?.length);
  if ((live.commandRequest.approvals.length || hasEndpointReceipt) && !await prisma.executionLog.findFirst({
    where: { commandRequestId, id: approvalReceiptId(target.id, target.server) }, select: { id: true },
  })) return failTarget(commandRequestId, target, t("backend.command.connectionChanged"));
  return { fence, authorizeDispatch, failTarget };
}

async function settleTargetExecution(
  commandRequestId: string,
  target: TargetExecutionRow,
  result: SshExecutionResult,
  controller: AbortController,
  expectedEpoch?: number,
) {
  const fence = reservationFence(target, expectedEpoch);
  const stoppedUnverified = Boolean(result.cancelled) && controller.signal.reason instanceof CommandCancellationStateUnknownError;
  const cancelled = Boolean(result.cancelled) && !stoppedUnverified;
  const succeeded = !result.cancelled && !result.outcomeUnknown && result.exitCode === 0;
  const nextTargetStatus = cancelled ? "CANCELLED" : succeeded ? "COMPLETED" : "FAILED";
  const rawStderr = stoppedUnverified
    ? [result.stderr.trim(), PLATFORM_NOTICE.stoppedUnverified].filter(Boolean).join("\n")
    : result.stderr || null;
  // Mask secrets at rest when `command.maskOutputAtRest` is true (default), without truncating.
  const maskedOutput = await maskOutputAtRestFor({
    stdout: result.stdout || null,
    stderr: rawStderr,
  });
  const targetUpdate = await writeReservation(commandRequestId, expectedEpoch, {
    where: {
      id: target.id,
      ...fence,
      status: { in: ["RUNNING", "CANCELLING", "APPROVED", "PENDING_APPROVAL"] },
    },
    data: {
      status: nextTargetStatus,
      stdout: maskedOutput.stdout,
      stderr: maskedOutput.stderr,
      exitCode: cancelled ? 130 : stoppedUnverified ? 255 : result.exitCode,
      finishedAt: new Date(),
      outcomeUnknown: result.outcomeUnknown === true,
    },
  });

  if (targetUpdate.count === 0) {
    return false;
  }

  const endpoint = `${target.server.name} (${target.server.host}:${target.server.port})`;
  const summary = stoppedUnverified
    ? commandLog("requestsPage.log.stopped", { target: endpoint })
    : cancelled
      ? commandLog("requestsPage.log.cancelled", { target: endpoint })
      : commandLog(succeeded ? "requestsPage.log.completed" : "requestsPage.log.failed", { target: endpoint, exitCode: result.exitCode });

  await writeExecutionLog({
    data: {
      commandRequestId,
      serverId: target.server.id,
      summary,
    },
  });

  return succeeded;
}

export async function executeTarget(
  commandRequestId: string,
  target: TargetExecutionRow,
  lease?: AbortSignal,
  expectedEpoch?: number,
) {
  const dispatch = await prepareTargetDispatch(commandRequestId, target, lease, expectedEpoch);
  if (!dispatch) return false;
  const { fence, authorizeDispatch, failTarget } = dispatch;

  const controller = new AbortController();
  const signal = lease ? AbortSignal.any([lease, controller.signal]) : controller.signal;
  const stopCancellationMonitor = await monitorCommandCancellation(target.id, controller);
  try {
    let result: SshExecutionResult | null = null;
    let fallbackReason: "AGENT_OFFLINE" | "AGENT_UNCLAIMED" | null = null;
    if (target.server.managementMode === "AGENT") {
      const timeoutMs = target.reviewedTimeoutMs ?? (await getCommandRuntimeConfigValues()).executionTimeoutMs;
      lease?.throwIfAborted();
      const agentResult = await executeCommandWithAgent({
        serverId: target.server.id,
        commandTargetId: target.id,
        ...(expectedEpoch !== undefined && { reservation: { commandRequestId, epoch: expectedEpoch, workerId: COMMAND_WORKER_ID, startedAt: target.startedAt } }),
        expectedIdentity: { tokenHash: target.server.agentTokenHash, teamId: target.server.teamId, endpoint: target.server },
        onUnavailable: (reason) => { fallbackReason = reason; },
        command: target.server.operatingSystem === "WINDOWS" ? windowsAgentCommand(target.commandRequest.command) : target.commandRequest.command,
        timeoutMs,
        signal,
      }).catch((error): SshExecutionResult & { authzRevoked?: boolean } => {
        if (error instanceof LeaseLostError) throw error;
        return {
          stdout: "",
          stderr: error instanceof Error ? error.message : "Agent execution failed",
          exitCode: 255,
          cancelled: false,
          outcomeUnknown: true,
        };
      });
      if (agentResult && "authzRevoked" in agentResult && agentResult.authzRevoked) {
        return failTarget(commandRequestId, target, agentResult.stderr, true);
      }
      result = agentResult;
      if (result) await writeExecutionLog({
        data: { commandRequestId, serverId: target.server.id, summary: commandLog("requestsPage.log.agent", { target: target.server.name }) },
      });
    }

    if (!result && target.server.operatingSystem === "WINDOWS") {
      return failTarget(commandRequestId, target, PLATFORM_NOTICE.noAgent(target.server.name));
    }

    const connectionType = target.server.connectionType;
    const privateKey = !result && connectionType === "SSH_KEY" ? decryptStoredSshKey(target.server.sshKey, target.server.teamId)?.privateKey : undefined;
    const password = !result && connectionType === "PASSWORD" && target.server.password
      ? decryptServerPassword(target.server.password) : undefined;
    if (!result && target.server.managementMode === "AGENT" && !privateKey && !password) {
      return failTarget(commandRequestId, target, t("backend.command.agentOfflineNoSshFallback", { name: target.server.name }));
    }

    if (!result && connectionType === "SSH_KEY" && !privateKey) {
      return failTarget(commandRequestId, target, t("backend.command.sshKeyLacksPrivateKey", { name: target.server.name }));
    }

    if (!result && connectionType === "PASSWORD" && !password) {
      return failTarget(commandRequestId, target, t("backend.command.passwordMissing", { name: target.server.name }));
    }

    const pinnedHostKey = target.server.hostKeySha256;
    if (!result && !pinnedHostKey?.trim()) {
      return failTarget(commandRequestId, target, t("backend.command.hostKeyNotPinnedRefused", { name: target.server.name }));
    }

    if (!result) {
      const { id, host, port, username, managementMode } = target.server;
      const current = await prisma.server.findUnique({
        where: {
          id, enabled: true, host, port, username, managementMode, connectionType,
          sshKeyId: target.server.sshKeyId, password: target.server.password,
          hostKeySha256: pinnedHostKey, teamId: target.server.teamId,
          operatingSystem: target.server.operatingSystem, agentTokenHash: target.server.agentTokenHash,
          ...(target.server.sshKey ? { sshKey: { is: { updatedAt: target.server.sshKey.updatedAt } } } : {}),
        },
        select: { id: true },
      });
      if (!current) return failTarget(commandRequestId, target, t("backend.command.connectionChanged"));
    }
    // Customer-added servers were checked to resolve to a public address when saved; the local ssh/ssh-keyscan
    // binaries would resolve the hostname again at dispatch, so a re-pointed DNS record reached loopback/LAN hosts.
    // Dial the address resolvePinnedCustomerSshHost vetted instead, as every ssh2 connection does.
    let dialHost = target.server.host;
    if (!result && target.server.origin === "CUSTOMER") {
      try {
        dialHost = await resolvePinnedCustomerSshHost(target.server.host);
      } catch (error) {
        return failTarget(commandRequestId, target, error instanceof Error ? error.message : t("backend.server.localHostPlatformOnly"));
      }
    }
    if (!result && target.server.managementMode === "AGENT") await writeExecutionLog({
      data: { commandRequestId, serverId: target.server.id, summary: commandLog("requestsPage.log.fallback", { target: target.server.name }) },
    });

    if (!result && target.server.managementMode === "AGENT") {
      // Waiting for an unclaimed Agent job can outlive the requester's grant.
      const fallbackAuthorization = await authorizeDispatch();
      if (!fallbackAuthorization.ok) {
        return failTarget(commandRequestId, target, agentDispatchDenialText(fallbackAuthorization.reason), true);
      }
    }
    let sshMarked = false;
    let lostReservation = false;
    const beforeDispatch = async () => {
      signal.throwIfAborted();
      const dispatched = await writeReservation(commandRequestId, expectedEpoch, {
        where: {
          id: target.id,
          status: { in: ["RUNNING", "APPROVED", "PENDING_APPROVAL"] },
          ...fence,
        },
        // Persist explicit SSH dispatch marker BEFORE opening SSH. Only a durable result clears uncertainty.
        data: { executionChannel: "SSH", fallbackReason, outcomeUnknown: true, sshDispatchedAt: new Date() },
      });
      if (!dispatched.count) {
        const cancelled = await writeReservation(commandRequestId, expectedEpoch, { where: { id: target.id, status: "CANCELLING", ...fence }, data: { status: "CANCELLED", exitCode: 130, finishedAt: new Date() } });
        if (cancelled.count) controller.abort(); else lostReservation = true;
        throw new LeaseLostError(commandRequestId);
      }
      sshMarked = true;
    };
    lease?.throwIfAborted();
    const usedSsh = !result;
    const liveOutput = followLiveOutput(async (output) => {
      const masked = await maskOutputAtRestFor({ stdout: output.stdout || null, stderr: output.stderr || null });
      await writeReservation(commandRequestId, expectedEpoch, { where: { id: target.id, ...fence, status: "RUNNING" }, data: masked });
    });
    result ??= await executeCommandOverSsh({
      onOutput: liveOutput.onOutput,
      host: dialHost,
      beforeDispatch,
      port: target.server.port,
      username: target.server.username,
      ...(connectionType === "SSH_KEY" && privateKey ? { privateKey } : {}),
      ...(connectionType === "PASSWORD" && password ? { password } : {}),
      command: target.commandRequest.command,
      reviewedTimeoutMs: target.reviewedTimeoutMs,
      targetId: target.id,
      hostKeySha256: (target.server as { hostKeySha256?: string | null }).hostKeySha256,
      signal,
    }).catch((error): SshExecutionResult => ({
      stdout: "",
      stderr: error instanceof Error ? error.message : "SSH execution failed",
      exitCode: controller.signal.aborted ? 130 : 255,
      cancelled: controller.signal.aborted,
      outcomeUnknown: sshMarked,
    })).finally(liveOutput.stop);

    lease?.throwIfAborted();
    if (lostReservation) throw new LeaseLostError(commandRequestId);
    if (usedSsh && !sshMarked) result = { ...result, exitCode: result.cancelled ? 130 : 255, outcomeUnknown: false };
    return await settleTargetExecution(commandRequestId, target, result, controller, expectedEpoch);
  } finally {
    stopCancellationMonitor();
  }
}

export async function reconcileRejectedTarget(
  commandRequestId: string,
  target: TargetExecutionRow,
  reasonValue: unknown,
  epoch?: number,
) {
  const reason = reasonValue instanceof Error ? reasonValue.message : String(reasonValue);
  const summary = `Command executor threw on ${target.server.name} (${target.server.host}:${target.server.port}): ${reason}`;
  const masked = await maskOutputAtRestFor({ stdout: null, stderr: summary.slice(0, 4000) });
  const won = await writeReservation(commandRequestId, epoch, {
    where: { id: target.id, ...reservationFence(target, epoch), status: { in: ["RUNNING", "CANCELLING"] } },
    data: {
      status: "FAILED",
      stderr: masked.stderr,
      exitCode: 255,
      finishedAt: new Date(),
    },
  });
  if (won.count) await writeExecutionLog({
    data: {
      commandRequestId,
      serverId: target.server.id,
      summary: (masked.stderr ?? "").slice(0, 2000),
    },
  });
}
