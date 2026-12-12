import type { CommandHaltReason } from "@prisma/client";

import { prisma } from "@/lib/db";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { SSH_KEY_CREDENTIAL_SELECT } from "@/lib/ssh/ssh-key-crypto";
import { verifyLockedCommandContent } from "../reviewed-content";
import { clampRolloutConcurrency } from "../schema";
import { lockDispatchParent, TERMINAL_TARGET_STATUSES } from "./dispatch-state";

export const TARGET_EXECUTION_INCLUDE = {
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

export type TargetExecutionRow = Awaited<ReturnType<typeof prisma.commandTarget.findMany>>[number] & {
  reviewedTimeoutMs?: number;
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

type ReservedBatch = {
  done: boolean;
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
export async function reserveNextEligibleTargets(
  commandRequestId: string,
  expectedEpoch: number | undefined,
  activeTargetIds: ReadonlySet<string>,
): Promise<ReservedBatch> {
  return prisma.$transaction(async (tx) => {
    await lockDispatchParent(tx, commandRequestId);
    const req = await tx.commandRequest.findUnique({
      where: { id: commandRequestId },
      select: {
        id: true,
        idempotencyKey: true,
        policyEvidence: true,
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
      return { done: true, targets: [], totalTargets: 0 };
    }
    if (expectedEpoch !== undefined && req.executionEpoch !== expectedEpoch) {
      throw new LeaseLostError(commandRequestId);
    }
    if (req.status !== "RUNNING") {
      return { done: true, targets: [], totalTargets: req.targets.length };
    }

    const reviewedTimeoutMs = await verifyLockedCommandContent(tx, commandRequestId, req, { reservationTargets: req.targets });
    const limit = clampRolloutConcurrency(req.maxConcurrency);
    const totalTargets = req.targets.length;
    // Snapshot the actual transport input before releasing the locks that verified it.
    const reserved = async (ids: string[]): Promise<ReservedBatch> => {
      const targets = await tx.commandTarget.findMany({
        where: { commandRequestId, id: { in: ids } }, include: TARGET_EXECUTION_INCLUDE,
        orderBy: [{ dispatchOrder: "asc" }, { id: "asc" }],
      });
      return { done: false, targets: targets.map(target => ({ ...target, reviewedTimeoutMs })), totalTargets };
    };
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
      return { done: true, targets: [], totalTargets };
    };

    if (req.haltReason) {
      if (queued.length > 0) {
        return doLatchHalt(req.haltReason);
      }
      return { done: true, targets: [], totalTargets };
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
          return { done: false, targets: [], totalTargets };
        }
        const claimed = await tx.commandTarget.updateMany({
          where: { id: canary.id, status: { in: ["APPROVED", "PENDING_APPROVAL"] } },
          data: { status: "RUNNING", startedAt: new Date() },
        });
        return claimed.count ? reserved([canary.id]) : { done: false, targets: [], totalTargets };
      }
      if (canary.status === "RUNNING" || canary.status === "CANCELLING") {
        if (!activeTargetIds.has(canary.id) && canary.status === "RUNNING" && !alreadyDispatchedRunning(canary)) {
          return reserved([canary.id]);
        }
        return { done: inFlightCount === 0, targets: [], totalTargets };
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
      return { done: false, targets: [], totalTargets };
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

    if (!candidatesToStart.length) return { done: inFlightCount === 0, targets: [], totalTargets };
    return reserved(candidatesToStart);
  });
}
