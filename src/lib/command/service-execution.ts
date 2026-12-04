import { matchingApprovalReceiptIds } from "./approval-identity";
import { randomUUID } from "node:crypto";
import type { CommandHaltReason, Prisma } from "@prisma/client";

import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { auditSystemAction } from "@/lib/audit/service";
import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { notifyCommandResult } from "@/lib/notification/service";
import { publishOperationTasksUpdated } from "@/lib/ws/operation-task-events";
import { decryptServerPassword, decryptStoredSshKey, SSH_KEY_CREDENTIAL_SELECT } from "@/lib/ssh/ssh-key-crypto";
import { resolvePinnedCustomerSshHost } from "@/lib/ssh/client";
import {
  type SshExecutionResult,
  cancelRunningCommandChild,
} from "./ssh-executor";
import { enqueueCommandExecutionJob } from "./execution-queue";
import { maskOutputAtRestFor } from "./output-masker-settings";
import { clampRolloutConcurrency } from "./schema";
import { executeCommandOverSsh, getCommandRuntimeConfigValues } from "./service-ssh";
import { executeCommandWithAgent } from "@/lib/server/agent-service";
import { assertRequesterMayExecuteCommand } from "@/lib/auth/command-execution-authz";
import { CommandCancellationStateUnknownError, monitorCommandCancellation } from "./cancellation";

export { executeCommandOverSsh, getCommandRuntimeConfigValues, setPasswordExecutorMode } from "./service-ssh";

const cmdExecLogger = createLogger("command-execution");

// Losing execution evidence must not replace a persisted transport outcome.
async function writeExecutionLog(args: Prisma.ExecutionLogCreateArgs) {
  try {
    await prisma.executionLog.create(args);
  } catch (error) {
    cmdExecLogger.warn("Could not persist command execution log", {
      commandRequestId: args.data.commandRequestId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export const COMMAND_WORKER_ID = `${process.pid}-${randomUUID()}`;

async function lockDispatchParent(tx: Prisma.TransactionClient, id: string) {
  if (typeof tx.$queryRaw === "function") {
    await lockForTransaction(tx, "command-dispatch", id);
    await tx.$queryRaw`SELECT id FROM command_requests WHERE id = ${id} FOR UPDATE`;
  }
}

function reservationFence(target: { startedAt: Date | null }, epoch?: number): Prisma.CommandTargetWhereInput {
  return epoch === undefined ? {} : { startedAt: target.startedAt, commandRequest: { executionEpoch: epoch, workerId: COMMAND_WORKER_ID } };
}

/** Take the same parent row lock as recovery before inspecting/updating a reservation. A relation
 * predicate alone could use a pre-recovery snapshot while waiting on the child row. */
async function writeReservation(id: string, epoch: number | undefined, args: Prisma.CommandTargetUpdateManyArgs) {
  if (epoch === undefined) return prisma.commandTarget.updateMany(args);
  return prisma.$transaction(async tx => {
    await lockDispatchParent(tx, id);
    return tx.commandTarget.updateMany(args);
  });
}

export function cancelActiveCommandChild(targetId: string) {
  return cancelRunningCommandChild(targetId);
}

/**
 * Legacy helper kept exported for compatibility tests. Enqueue now leaves
 * targets in `APPROVED` so the worker reserves slots lazily under canary and
 * concurrency bounds.
 */
export async function markTargetsRunning(commandRequestId: string, client: Prisma.TransactionClient = prisma) {
  await client.commandTarget.updateMany({
    where: {
      commandRequestId,
      status: { in: ["PENDING_APPROVAL", "APPROVED"] },
    },
    data: {
      status: "RUNNING",
      startedAt: new Date(),
    },
  });
}

const TERMINAL_TARGET_STATUSES = new Set([
  "CANCELLED",
  "COMPLETED",
  "FAILED",
  "REJECTED",
]);

/** Request statuses that must not spawn new SSH (recovery may mark FAILED first). */
const TERMINAL_REQUEST_STATUSES = new Set([
  "CANCELLED",
  "COMPLETED",
  "FAILED",
  "REJECTED",
]);

const TARGET_EXECUTION_INCLUDE = {
  server: {
    select: {
      id: true,
      name: true,
      host: true,
      port: true,
      username: true,
      connectionType: true,
      sshKeyId: true,
      managementMode: true,
      operatingSystem: true,
      teamId: true,
      // A customer-added host is dialled through its pinned public address (see executeTarget).
      origin: true,
      agentTokenHash: true,
      agentLastSeenAt: true,
      password: true,
      hostKeySha256: true,
      sshKey: {
        select: {
          id: true,
          name: true,
          updatedAt: true,
          ...SSH_KEY_CREDENTIAL_SELECT,
        },
      },
    },
  },
  commandRequest: {
    select: { command: true, title: true },
  },
} as const;

type TargetExecutionRow = Awaited<ReturnType<typeof prisma.commandTarget.findMany>>[number] & {
  server: {
    id: string;
    name: string;
    host: string;
    port: number;
    username: string;
    connectionType: "SSH_KEY" | "PASSWORD";
    sshKeyId: string | null;
    managementMode: "DIRECT" | "AGENT";
    operatingSystem: string;
    teamId: string | null;
    origin?: string | null;
    agentTokenHash: string | null;
    hostKeySha256: string | null;
    agentLastSeenAt: Date | null;
    password: string | null;
    sshKey: { id: string; teamId: string | null; name: string; updatedAt: Date; privateKey: string | null; passphrase: string | null } | null;
  };
  commandRequest: { command: string; title: string };
};

/**
 * Latch the first halt reason on a rolling/canary request and mark ONLY
 * unreserved `APPROVED` targets as `CANCELLED` with `skipReason`.
 * Already-dispatched `RUNNING` peers are NEVER aborted mid-transport (INV-C2).
 */
export async function latchCommandHalt(
  commandRequestId: string,
  reason: CommandHaltReason,
  expectedEpoch?: number,
): Promise<boolean> {
  if (typeof prisma.$transaction !== "function") return false;
  return prisma.$transaction(async (tx) => {
    await lockDispatchParent(tx, commandRequestId);
    const req = await tx.commandRequest.findUnique({
      where: { id: commandRequestId },
      select: { id: true, status: true, executionEpoch: true, haltReason: true },
    });
    if (!req || TERMINAL_REQUEST_STATUSES.has(req.status)) return false;
    if (expectedEpoch !== undefined && req.executionEpoch !== expectedEpoch) return false;

    const effectiveReason = req.haltReason ?? reason;
    const now = new Date();
    if (!req.haltReason) {
      const won = await tx.commandRequest.updateMany({
        where: {
          id: commandRequestId,
          haltReason: null,
          ...(expectedEpoch !== undefined ? { executionEpoch: expectedEpoch } : {}),
        },
        data: { haltReason: effectiveReason, haltedAt: now },
      });
      if (!won.count) return false;
    }
    // Cancel ONLY unreserved queued targets — never touch RUNNING peers, and
    // leave skipped rows with no startedAt / executionChannel / exitCode / outcomeUnknown.
    const skipped = await tx.commandTarget.updateMany({
      where: {
        commandRequestId,
        status: { in: ["APPROVED", "PENDING_APPROVAL"] },
      },
      data: {
        status: "CANCELLED",
        skipReason: effectiveReason,
        finishedAt: now,
      },
    });
    if (skipped.count > 0 || !req.haltReason) {
      await tx.executionLog.create({
        data: {
          commandRequestId,
          serverId: null,
          summary: `Rollout halted (${effectiveReason}); skipped ${skipped.count} unreserved queued target(s) while already-dispatched peers drain.`,
        },
      });
    }
    return true;
  });
}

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
): Promise<boolean> {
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

export async function executeTarget(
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
        summary: `Skipped SSH for ${target.server.name} (${target.server.host}:${target.server.port}): target/request already terminal (${live?.status ?? "missing"} / ${live?.commandRequest.status ?? "missing"}).`,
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
    { requireExecutePermission: live.commandRequest.approvals.length === 0 },
  );
  const authorization = await authorizeDispatch();
  if (!authorization.ok) {
    return failTarget(commandRequestId, target, `Command dispatch denied: ${authorization.reason}`, true);
  }

  // Removing an approver can cascade the approval row. The endpoint receipt still fences dispatch.
  const hasEndpointReceipt = Boolean(live.commandRequest.executionLogs?.length);
  if ((live.commandRequest.approvals.length || hasEndpointReceipt) && !await prisma.executionLog.findFirst({
    where: { commandRequestId, id: { in: matchingApprovalReceiptIds(target.id, target.server) } }, select: { id: true },
  })) return failTarget(commandRequestId, target, t("backend.command.connectionChanged"));

  const controller = new AbortController();
  const signal = lease ? AbortSignal.any([lease, controller.signal]) : controller.signal;
  const stopCancellationMonitor = await monitorCommandCancellation(target.id, controller);
  try {
    let result: SshExecutionResult | null = null;
    let fallbackReason: "AGENT_OFFLINE" | "AGENT_UNCLAIMED" | null = null;
    if (target.server.managementMode === "AGENT") {
      const runtime = await getCommandRuntimeConfigValues();
      lease?.throwIfAborted();
      const agentResult = await executeCommandWithAgent({
        serverId: target.server.id,
        commandTargetId: target.id,
        ...(expectedEpoch !== undefined && { reservation: { commandRequestId, epoch: expectedEpoch, workerId: COMMAND_WORKER_ID, startedAt: target.startedAt } }),
        expectedIdentity: { tokenHash: target.server.agentTokenHash, teamId: target.server.teamId, endpoint: target.server },
        onUnavailable: (reason) => { fallbackReason = reason; },
        command: target.commandRequest.command,
        timeoutMs: runtime.executionTimeoutMs,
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
        return failTarget(commandRequestId, target, agentResult.stderr || "Command dispatch denied", true);
      }
      result = agentResult;
      if (result) await writeExecutionLog({
        data: { commandRequestId, serverId: target.server.id, summary: `Agent execution on ${target.server.name}.` },
      });
    }

    if (!result && target.server.operatingSystem === "WINDOWS") {
      const summary = `Agent unavailable on ${target.server.name}; Windows nodes have no SSH fallback channel.`;
      return failTarget(commandRequestId, target, summary);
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
      data: { commandRequestId, serverId: target.server.id, summary: `Agent unavailable on ${target.server.name}; falling back to direct SSH.` },
    });

    if (!result && target.server.managementMode === "AGENT") {
      // Waiting for an unclaimed Agent job can outlive the requester's grant.
      const fallbackAuthorization = await authorizeDispatch();
      if (!fallbackAuthorization.ok) {
        return failTarget(commandRequestId, target, `Command dispatch denied: ${fallbackAuthorization.reason}`, true);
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
    result ??= await executeCommandOverSsh({
      host: dialHost,
      beforeDispatch,
      port: target.server.port,
      username: target.server.username,
      ...(connectionType === "SSH_KEY" && privateKey ? { privateKey } : {}),
      ...(connectionType === "PASSWORD" && password ? { password } : {}),
      command: target.commandRequest.command,
      targetId: target.id,
      hostKeySha256: (target.server as { hostKeySha256?: string | null }).hostKeySha256,
      signal,
    }).catch((error): SshExecutionResult => ({
      stdout: "",
      stderr: error instanceof Error ? error.message : "SSH execution failed",
      exitCode: controller.signal.aborted ? 130 : 255,
      cancelled: controller.signal.aborted,
      outcomeUnknown: sshMarked,
    }));

    lease?.throwIfAborted();
    if (lostReservation) throw new LeaseLostError(commandRequestId);
    if (usedSsh && !sshMarked) result = { ...result, exitCode: result.cancelled ? 130 : 255, outcomeUnknown: false };
    const stoppedUnverified = Boolean(result.cancelled) && controller.signal.reason instanceof CommandCancellationStateUnknownError;
    const cancelled = Boolean(result.cancelled) && !stoppedUnverified;
    const succeeded = !result.cancelled && !result.outcomeUnknown && result.exitCode === 0;
    const nextTargetStatus = cancelled ? "CANCELLED" : succeeded ? "COMPLETED" : "FAILED";
    const unverifiedNotice = "Stopped by the platform, not by an operator: the cancellation state of this command could not be read from the database (the lookup failed or took over 5 seconds), and a command that cannot be cancelled is not left running.";
    const rawStderr = stoppedUnverified
      ? [result.stderr.trim(), unverifiedNotice].filter(Boolean).join("\n")
      : result.stderr || null;
    // INV-M1: mask secrets at rest when `command.maskOutputAtRest` is true (default), without truncating.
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

    const summary = stoppedUnverified
      ? `Command on ${target.server.name} (${target.server.host}:${target.server.port}) was stopped by the platform: its cancellation state could not be read from the database. The remote process may still be running.`
      : cancelled
      ? `Command on ${target.server.name} (${target.server.host}:${target.server.port}) was cancelled by the operator.`
      : succeeded
        ? `Command completed on ${target.server.name} (${target.server.host}:${target.server.port}) with exit code 0.`
        : `Command failed on ${target.server.name} (${target.server.host}:${target.server.port}) with exit code ${result.exitCode}.`;

    await writeExecutionLog({
      data: {
        commandRequestId,
        serverId: target.server.id,
        summary,
      },
    });

    return succeeded;
  } finally {
    stopCancellationMonitor();
  }
}

/** Bound concurrent SSH/target fan-out (aligned with RECOVER_*_CONCURRENCY). */
const EXECUTE_TARGETS_CONCURRENCY = 5;

/** Targets are read in pages so a request of any size runs every one of them. */
const EXECUTE_TARGETS_PAGE = 500;

async function reconcileRejectedTarget(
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

type ReservedBatch = {
  done: boolean;
  waitingForInFlight: boolean;
  targets: TargetExecutionRow[];
  totalTargets: number;
};

/**
 * Reserve the next eligible targets under a short advisory-locked transaction
 * (NO SSH/Agent I/O inside the transaction). Enforces:
 * - Epoch fencing & non-terminal RUNNING check
 * - `canaryFirst`: only ordinal 0 runs until COMPLETED + exitCode=0 + !outcomeUnknown
 * - `stopOnFailure`: halts further admissions after first durable non-success
 * - `outcomeUnknown`: ALWAYS halts further admissions so concurrency bounds hold
 * - `maxConcurrency` (clamped 1..5): refills slots as individual peers finish
 */
async function reserveNextEligibleTargets(
  commandRequestId: string,
  expectedEpoch: number | undefined,
  activeTargetIds: ReadonlySet<string>,
): Promise<ReservedBatch> {
  const reservedIds = await prisma.$transaction(async (tx) => {
    await lockDispatchParent(tx, commandRequestId);
    const req = await tx.commandRequest.findUnique({
      where: { id: commandRequestId },
      select: {
        id: true,
        status: true,
        executionEpoch: true,
        canaryFirst: true,
        maxConcurrency: true,
        stopOnFailure: true,
        haltReason: true,
        targets: {
          orderBy: [{ dispatchOrder: "asc" }, { id: "asc" }],
          select: {
            id: true,
            status: true,
            dispatchOrder: true,
            exitCode: true,
            outcomeUnknown: true,
            skipReason: true,
            sshDispatchedAt: true,
          },
        },
      },
    });
    if (!req) {
      return { done: true, waitingForInFlight: false, ids: [] as string[], totalTargets: 0 };
    }
    if (expectedEpoch !== undefined && req.executionEpoch !== expectedEpoch) {
      throw new LeaseLostError(commandRequestId);
    }
    if (req.status !== "RUNNING") {
      return { done: true, waitingForInFlight: false, ids: [] as string[], totalTargets: req.targets.length };
    }

    const limit = clampRolloutConcurrency(req.maxConcurrency);
    const totalTargets = req.targets.length;
    const queued = req.targets.filter((target) => target.status === "APPROVED" || target.status === "PENDING_APPROVAL");
    const foreignRunning = req.targets.filter(
      (target) => target.status === "RUNNING" && !activeTargetIds.has(target.id),
    );
    const agentJobTargetIds = new Set<string>();
    const agentLookupIds = foreignRunning.filter((target) => target.sshDispatchedAt == null).map((target) => target.id);
    if (agentLookupIds.length > 0 && typeof tx.serverAgentJob?.findMany === "function") {
      const existingAgentJobs = await tx.serverAgentJob.findMany({
        where: { commandTargetId: { in: agentLookupIds }, NOT: { status: "CANCELLED", claimedAt: null, completedAt: { not: null } } },
        select: { commandTargetId: true },
      });
      for (const job of Array.isArray(existingAgentJobs) ? existingAgentJobs : []) {
        if (job.commandTargetId) agentJobTargetIds.add(job.commandTargetId);
      }
    }
    const alreadyDispatchedRunning = (target: (typeof req.targets)[number]) =>
      target.sshDispatchedAt != null || agentJobTargetIds.has(target.id);
    const preReservedLegacyRunning = foreignRunning.filter((target) => !alreadyDispatchedRunning(target));
    const inFlightCount = activeTargetIds.size;

    const doLatchHalt = async (reason: CommandHaltReason) => {
      const now = new Date();
      const effectiveReason = req.haltReason ?? reason;
      if (!req.haltReason) {
        const won = await tx.commandRequest.updateMany({
          where: { id: commandRequestId, executionEpoch: req.executionEpoch, haltReason: null },
          data: { haltReason: effectiveReason, haltedAt: now },
        });
        if (!won.count) throw new LeaseLostError(commandRequestId);
      }
      const skipped = await tx.commandTarget.updateMany({
        where: {
          commandRequestId,
          status: { in: ["APPROVED", "PENDING_APPROVAL"] },
        },
        data: {
          status: "CANCELLED",
          skipReason: effectiveReason,
          finishedAt: now,
        },
      });
      if (skipped.count > 0 || !req.haltReason) {
        await tx.executionLog.create({
          data: {
            commandRequestId,
            serverId: null,
            summary: `Rollout halted (${effectiveReason}); skipped ${skipped.count} unreserved queued target(s).`,
          },
        });
      }
      return { done: true, waitingForInFlight: false, ids: [] as string[], totalTargets };
    };

    if (req.haltReason) {
      if (queued.length > 0) {
        return doLatchHalt(req.haltReason);
      }
      return { done: true, waitingForInFlight: false, ids: [] as string[], totalTargets };
    }

    // Any settled target with an uncertain remote outcome (FAILED or CANCELLED
    // after SSH/Agent dispatch) halts further admissions so an unconfirmed
    // remote process can never breach the claimed concurrency bound.
    const hasUnknownOutcome = req.targets.some(
      (target) => TERMINAL_TARGET_STATUSES.has(target.status) && target.outcomeUnknown === true,
    );
    if (hasUnknownOutcome) {
      return doLatchHalt("OUTCOME_UNKNOWN");
    }

    // Canary gate: ordinal 0 must succeed cleanly before any other target is reserved.
    if (req.canaryFirst && totalTargets > 1) {
      const canary = req.targets[0];
      if (!canary) {
        return doLatchHalt("CANARY_FAILED");
      }
      if (canary.status === "APPROVED" || canary.status === "PENDING_APPROVAL") {
        if (inFlightCount > 0) {
          return { done: false, waitingForInFlight: true, ids: [] as string[], totalTargets };
        }
        const claimed = await tx.commandTarget.updateMany({
          where: { id: canary.id, status: { in: ["APPROVED", "PENDING_APPROVAL"] } },
          data: { status: "RUNNING", startedAt: new Date() },
        });
        return {
          done: false,
          waitingForInFlight: claimed.count === 0,
          ids: claimed.count > 0 ? [canary.id] : [],
          totalTargets,
        };
      }
      if (canary.status === "RUNNING" || canary.status === "CANCELLING") {
        if (!activeTargetIds.has(canary.id) && canary.status === "RUNNING" && !alreadyDispatchedRunning(canary)) {
          return { done: false, waitingForInFlight: false, ids: [canary.id], totalTargets };
        }
        return {
          done: inFlightCount === 0,
          waitingForInFlight: inFlightCount > 0,
          ids: [] as string[],
          totalTargets,
        };
      }
      const canaryPassed =
        canary.status === "COMPLETED" && canary.exitCode === 0 && !canary.outcomeUnknown;
      if (!canaryPassed) {
        return doLatchHalt("CANARY_FAILED");
      }
    }

    // Stop-on-failure gate after canary passes (or when canaryFirst=false).
    if (req.stopOnFailure) {
      const hasDurableFailure = req.targets.some(
        (target) =>
          target.status === "FAILED" ||
          (target.status === "COMPLETED" && target.exitCode !== 0) ||
          (target.status === "CANCELLED" && !target.skipReason),
      );
      if (hasDurableFailure) {
        return doLatchHalt("TARGET_FAILED");
      }
    }

    const capacity = Math.max(0, limit - inFlightCount);
    if (capacity === 0) {
      return { done: false, waitingForInFlight: true, ids: [] as string[], totalTargets };
    }

    const candidatesToStart: string[] = [];
    // Support legacy/test rows that were already stamped RUNNING before executeTargets began.
    for (const target of preReservedLegacyRunning) {
      if (candidatesToStart.length >= capacity) break;
      candidatesToStart.push(target.id);
    }
    const now = new Date();
    for (const target of queued) {
      if (candidatesToStart.length >= capacity) break;
      const claimed = await tx.commandTarget.updateMany({
        where: { id: target.id, status: { in: ["APPROVED", "PENDING_APPROVAL"] } },
        data: { status: "RUNNING", startedAt: now },
      });
      if (claimed.count > 0) {
        candidatesToStart.push(target.id);
      }
    }

    if (candidatesToStart.length === 0) {
      return {
        done: inFlightCount === 0,
        waitingForInFlight: inFlightCount > 0,
        ids: [],
        totalTargets,
      };
    }
    return { done: false, waitingForInFlight: false, ids: candidatesToStart, totalTargets };
  });

  if (reservedIds.ids.length === 0) {
    return {
      done: reservedIds.done,
      waitingForInFlight: reservedIds.waitingForInFlight,
      targets: [],
      totalTargets: reservedIds.totalTargets,
    };
  }

  const rows = (await prisma.commandTarget.findMany({
    where: { id: { in: reservedIds.ids } },
    include: TARGET_EXECUTION_INCLUDE,
    orderBy: [{ dispatchOrder: "asc" }, { id: "asc" }],
  })) as TargetExecutionRow[];

  return {
    done: false,
    waitingForInFlight: false,
    targets: rows,
    totalTargets: reservedIds.totalTargets,
  };
}

export async function executeTargets(
  commandRequestId: string,
  signal?: AbortSignal,
  expectedEpoch?: number,
) {
  // Check whether the request row is available (real DB / full integration tests).
  // Minimal unit-test mocks that only mock `commandTarget.findMany` fall back to
  // the legacy paged executor so existing mocked tests remain deterministic.
  const requestMeta =
    typeof prisma.commandRequest?.findUnique === "function"
      ? await prisma.commandRequest.findUnique({
          where: { id: commandRequestId },
          select: {
            id: true,
            status: true,
            canaryFirst: true,
            maxConcurrency: true,
            stopOnFailure: true,
            executionEpoch: true,
          },
        })
      : null;

  const hasRolloutMeta = Boolean(
    requestMeta &&
    typeof requestMeta.canaryFirst === "boolean" &&
    typeof requestMeta.maxConcurrency === "number" &&
    typeof requestMeta.stopOnFailure === "boolean",
  );

  if (!hasRolloutMeta) {
    let totalCount = 0;
    let completedCount = 0;
    let cursor: string | undefined;
    do {
      const page = await executeTargetPage(commandRequestId, cursor, signal, expectedEpoch);
      totalCount += page.totalCount;
      completedCount += page.completedCount;
      cursor = page.totalCount === EXECUTE_TARGETS_PAGE ? page.lastId : undefined;
    } while (cursor);
    return { totalCount, completedCount };
  }

  const active = new Map<string, Promise<{ targetId: string; succeeded: boolean; error?: unknown }>>();
  let completedCount = 0;
  let totalCount = 0;

  for (;;) {
    signal?.throwIfAborted();
    const batch = await reserveNextEligibleTargets(
      commandRequestId,
      expectedEpoch,
      new Set(active.keys()),
    );
    totalCount = Math.max(totalCount, batch.totalTargets);

    for (const target of batch.targets) {
      if (active.has(target.id)) continue;
      const promise = executeTarget(commandRequestId, target, signal, expectedEpoch)
        .then((succeeded) => ({ targetId: target.id, succeeded }))
        .catch(async (error) => {
          if (error instanceof LeaseLostError || signal?.aborted) {
            return { targetId: target.id, succeeded: false, error };
          }
          // Reconcile immediately instead of leaving the target RUNNING until page end.
          await reconcileRejectedTarget(commandRequestId, target, error, expectedEpoch);
          return { targetId: target.id, succeeded: false };
        });
      active.set(target.id, promise);
    }

    if (active.size === 0) {
      if (batch.done || batch.targets.length === 0) break;
      continue;
    }

    // Slot refill: wake as soon as ANY single active target finishes.
    const finished = await Promise.race(active.values());
    active.delete(finished.targetId);
    if (finished.error) {
      // Wait for remaining in-flight promises to observe abort/lease-loss before throwing.
      await Promise.allSettled(active.values());
      throw finished.error;
    }
    if (finished.succeeded) {
      completedCount += 1;
    }
  }

  return { totalCount, completedCount };
}

async function executeTargetPage(
  commandRequestId: string,
  cursor: string | undefined,
  signal?: AbortSignal,
  expectedEpoch?: number,
) {
  const targets = (await prisma.commandTarget.findMany({
    where: { commandRequestId },
    include: TARGET_EXECUTION_INCLUDE,
    orderBy: [{ dispatchOrder: "asc" }, { id: "asc" }],
    take: EXECUTE_TARGETS_PAGE,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  })) as TargetExecutionRow[];

  const results: PromiseSettledResult<boolean>[] = new Array(targets.length);
  for (let i = 0; i < targets.length; i += EXECUTE_TARGETS_CONCURRENCY) {
    signal?.throwIfAborted();
    const chunk = targets.slice(i, i + EXECUTE_TARGETS_CONCURRENCY);
    const chunkResults = await Promise.allSettled(
      chunk.map((target) => executeTarget(commandRequestId, target, signal, expectedEpoch)),
    );
    for (let j = 0; j < chunkResults.length; j++) {
      results[i + j] = chunkResults[j]!;
    }
  }
  signal?.throwIfAborted();
  const rejectedIndexes: number[] = [];
  results.forEach((result, index) => {
    if (result.status === "rejected") rejectedIndexes.push(index);
  });
  if (rejectedIndexes.length > 0) {
    await Promise.all(
      rejectedIndexes.map(async (index) => {
        const target = targets[index];
        const settled = results[index];
        if (!target || !settled || settled.status !== "rejected") return;
        await reconcileRejectedTarget(commandRequestId, target, settled.reason, expectedEpoch);
      }),
    );
  }
  const completedCount = results.filter(
    (result) => result.status === "fulfilled" && result.value,
  ).length;

  return { totalCount: targets.length, completedCount, lastId: targets.at(-1)?.id };
}

export async function heartbeatRunningCommandRequest(
  commandRequestId: string,
  expectedEpoch?: number,
) {
  const now = new Date();
  return prisma.commandRequest.updateMany({
    where: {
      id: commandRequestId,
      status: { in: ["RUNNING", "CANCELLING"] },
      ...(expectedEpoch !== undefined ? { executionEpoch: expectedEpoch } : {}),
    },
    data: {
      updatedAt: now,
      workerId: COMMAND_WORKER_ID,
      workerHeartbeatAt: now,
    },
  });
}

export async function executeAndFinalizeCommand(
  commandRequestId: string,
  lease?: AbortSignal,
  expectedEpoch?: number,
) {
  await Promise.resolve();
  const request = await prisma.commandRequest.findUnique({
    where: { id: commandRequestId },
    include: { targets: true },
  });

  if (!request) {
    throw new Error("Command request not found");
  }

  if (TERMINAL_REQUEST_STATUSES.has(request.status)) {
    return request;
  }

  const effectiveEpoch =
    expectedEpoch !== undefined
      ? expectedEpoch
      : typeof request.executionEpoch === "number"
        ? request.executionEpoch
        : undefined;
  if (
    expectedEpoch !== undefined &&
    typeof request.executionEpoch === "number" &&
    request.executionEpoch !== expectedEpoch
  ) {
    // Stale execution job fenced by a newer recovery epoch — exit cleanly without mutating state.
    return request;
  }

  const runtimeConfig = await getCommandRuntimeConfigValues();
  const heartbeatIntervalMs = runtimeConfig.executionHeartbeatMs;
  const heartbeatLost = new AbortController();
  const signal = lease ? AbortSignal.any([lease, heartbeatLost.signal]) : heartbeatLost.signal;
  const renew = async () => {
    signal.throwIfAborted();
    const updated = await heartbeatRunningCommandRequest(commandRequestId, effectiveEpoch);
    if (!updated.count) heartbeatLost.abort(new LeaseLostError(commandRequestId));
  };
  let heartbeat: NodeJS.Timeout | null = setInterval(() => {
    renew().catch((err) => { cmdExecLogger.warn("heartbeatRunningCommandRequest failed", { error: err instanceof Error ? err.message : String(err) }); });
  }, heartbeatIntervalMs);
  heartbeat.unref?.();

  try {
    await renew();
    signal.throwIfAborted();
    await executeTargets(commandRequestId, signal, effectiveEpoch);
    signal.throwIfAborted();

    return await settleCommandRequest(commandRequestId, undefined, effectiveEpoch);
  } finally {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  }
}

async function settleCommandRequest(
  commandRequestId: string,
  executorError?: string,
  expectedEpoch?: number,
) {
  const maskedExecutorError =
    executorError !== undefined
      ? (await maskOutputAtRestFor({ stdout: null, stderr: executorError })).stderr ?? executorError
      : undefined;

  const result = await prisma.$transaction(async tx => {
    const epochClause = expectedEpoch !== undefined ? { executionEpoch: expectedEpoch } : {};
    if (maskedExecutorError !== undefined) {
      // Lock the parent first, in the same order as withdrawal and recovery.
      const active = await tx.commandRequest.updateMany({
        where: { id: commandRequestId, status: { in: ["RUNNING", "CANCELLING", "APPROVED"] }, ...epochClause },
        data: { workerHeartbeatAt: new Date() },
      });
      if (active.count) {
        await tx.commandTarget.updateMany({
          where: { commandRequestId, status: { in: ["RUNNING", "CANCELLING", "APPROVED", "PENDING_APPROVAL"] } },
          data: { status: "FAILED", stderr: maskedExecutorError, exitCode: 255, finishedAt: new Date() },
        });
      } else {
        return { row: await tx.commandRequest.findUniqueOrThrow({ where: { id: commandRequestId } }) };
      }
    }
    const request = await tx.commandRequest.findUnique({
      where: { id: commandRequestId },
      include: { targets: { select: { status: true, skipReason: true } } },
    });
    if (!request) throw new Error("Command request not found");
    if (TERMINAL_REQUEST_STATUSES.has(request.status)) return { row: request };
    if (
      expectedEpoch !== undefined &&
      typeof request.executionEpoch === "number" &&
      request.executionEpoch !== expectedEpoch
    ) {
      return { row: request };
    }
    const statuses = request.targets.map(target => target.status);
    if (statuses.some(status => !TERMINAL_TARGET_STATUSES.has(status))) throw new Error("Command targets have not all settled");

    const totalCount = statuses.length;
    const completedCount = statuses.filter(status => status === "COMPLETED").length;
    const skippedCount = request.targets.filter(
      (target) => target.status === "CANCELLED" && Boolean(target.skipReason),
    ).length;
    const hasFailureOrHalt = statuses.includes("FAILED") || Boolean(request.haltReason) || skippedCount > 0;
    const cancelled = !hasFailureOrHalt && (
      (totalCount > 0 && statuses.every(status => status === "CANCELLED")) ||
      (request.status === "CANCELLING" && !statuses.includes("FAILED"))
    );
    let status: "CANCELLED" | "COMPLETED" | "FAILED" = cancelled ? "CANCELLED"
      : totalCount > 0 && completedCount === totalCount ? "COMPLETED" : "FAILED";
    let won = await tx.commandRequest.updateMany({
      where: {
        id: commandRequestId,
        status: request.status === "CANCELLING" ? "CANCELLING" : { in: ["RUNNING", "APPROVED"] },
        ...epochClause,
      },
      data: { status, workerId: null, workerHeartbeatAt: null },
    });
    if (!won.count && request.status !== "CANCELLING") {
      status = hasFailureOrHalt ? "FAILED" : "CANCELLED";
      won = await tx.commandRequest.updateMany({
        where: { id: commandRequestId, status: "CANCELLING", ...epochClause },
        data: { status, workerId: null, workerHeartbeatAt: null },
      });
    }
    const row = await tx.commandRequest.findUniqueOrThrow({ where: { id: commandRequestId } });
    return {
      row,
      event: won.count
        ? {
            status,
            completedCount,
            totalCount,
            skippedCount,
            haltReason: request.haltReason ?? null,
            title: request.title,
            requesterId: request.requesterId,
            teamId: request.teamId,
          }
        : undefined,
    };
  });

  if (result.event) {
    const { status, completedCount, totalCount, skippedCount, haltReason, title, requesterId, teamId } = result.event;
    const summary = status === "CANCELLED" ? "Background SSH execution stopped because the operator cancelled the command request."
      : status === "COMPLETED" ? `Background SSH execution completed ${completedCount}/${totalCount} targets.`
      : executorError ? `Command background executor failed: ${executorError}`
      : haltReason ? `Background rollout halted (${haltReason}): completed ${completedCount}/${totalCount} targets, skipped ${skippedCount} queued target(s).`
      : completedCount ? `Background SSH execution only completed ${completedCount}/${totalCount} targets; please check failed node logs.`
      : totalCount ? `Background SSH execution failed; ${totalCount} targets all incomplete.`
      : "Background SSH execution found no executable targets.";
    const outcome = status === "COMPLETED" ? "completed" : status === "CANCELLED" ? "cancelled" : "failed";
    await writeExecutionLog({ data: { commandRequestId, serverId: null, summary } });
    await auditSystemAction(status === "COMPLETED" ? "command.execute.completed" : status === "CANCELLED" ? "command.execute.cancelled" : "command.execute.failed", {
      commandRequestId, title, status, completedCount, totalCount, skippedCount,
      ...(haltReason ? { haltReason } : {}),
      summary, requesterId,
      ...(executorError ? { phase: "executor_error" } : {}),
    }, status === "FAILED" ? "WARNING" : "INFO", teamId);
    publishOperationTasksUpdated({
      source: "command",
      teamId,
      ownerUserId: requesterId,
    });
    notifyCommandResult(requesterId, title, outcome, teamId, commandRequestId).catch(error =>
      cmdExecLogger.warn("notifyCommandResult failed", { error: String(error), commandRequestId }));
    import("@/lib/ai/hosted-outcome")
      .then(({ projectCommandOutcomeToHostedAction }) => projectCommandOutcomeToHostedAction(commandRequestId))
      .catch((error) => cmdExecLogger.warn("projectCommandOutcomeToHostedAction failed", { error: String(error), commandRequestId }));
  }
  return result.row;
}

export async function markCommandExecutionFailed(
  commandRequestId: string,
  error: unknown,
  expectedEpoch?: number,
) {
  await settleCommandRequest(
    commandRequestId,
    error instanceof Error ? error.message : "Command background execution failed",
    expectedEpoch,
  );
}

export function scheduleCommandExecution(commandRequestId: string) {
  return enqueueCommandExecutionJob({
    commandRequestId,
    summary: `Command request ${commandRequestId} has been enqueued for background execution`,
  });
}

export async function enqueueApprovedCommandExecution(
  commandRequestId: string,
  summary: string,
) {
  const outcome = await prisma.$transaction(async tx => {
    const claimed = await tx.commandRequest.updateMany({
      where: { id: commandRequestId, status: "APPROVED" },
      data: { status: "RUNNING", workerId: COMMAND_WORKER_ID, workerHeartbeatAt: new Date() },
    });
    if (!claimed.count) return null;
    // Queue invariant (R20 Item 3): keep targets `APPROVED` without stamping
    // `RUNNING`/`startedAt` so canary/concurrency reservation controls dispatch.
    await tx.commandTarget.updateMany({
      where: { commandRequestId, status: "PENDING_APPROVAL" },
      data: { status: "APPROVED" },
    });
    const req = await tx.commandRequest.findUnique({
      where: { id: commandRequestId },
      select: { teamId: true, requesterId: true, executionEpoch: true },
    });
    await tx.executionLog.create({ data: { commandRequestId, serverId: null, summary } });
    const epoch = typeof req?.executionEpoch === "number" && req.executionEpoch > 0 ? req.executionEpoch : undefined;
    await enqueueCommandExecutionJob(
      { commandRequestId, summary, ...(epoch !== undefined ? { executionEpoch: epoch } : {}) },
      tx,
    );
    return { teamId: req?.teamId ?? null, requesterId: req?.requesterId ?? null };
  });
  if (outcome) {
    publishOperationTasksUpdated({
      source: "command",
      teamId: outcome.teamId,
      ownerUserId: outcome.requesterId,
    });
    return true;
  }
  return false;
}
