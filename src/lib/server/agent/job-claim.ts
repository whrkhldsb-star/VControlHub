import type { ServerAgentJob } from "@prisma/client";
import { assertRequesterMayExecuteCommand } from "@/lib/auth/command-execution-authz";
import { agentAttemptEpoch } from "@/lib/command/agent-attempt";
import { prisma } from "@/lib/db";
import { DB_UTC_NOW } from "@/lib/db/utc-now";
import { agentDispatchDenialText } from "@/lib/ssh/agent-dispatch-denial";
import { AGENT_FRESH_MS } from "@/lib/ssh/agent-transport";
import { isAgentDraining } from "./identity";
import { claimCredentialWhere } from "./job-receipts";
import { AGENT_JOB_HEARTBEAT_MS, AGENT_PENDING_GRACE_MS, AGENT_STALE_PENDING_SWEEP } from "./constants";

const AGENT_LEGACY_CLAIMED_STALE_MS = AGENT_FRESH_MS;

/**
 * The oldest PENDING job of a server that an Agent may still run: created less
 * than its own timeout and the grace ago.
 *
 * The columns hold UTC wall time, so the clock they are compared with is UTC
 * wall time too. A bare `now()` is a timestamptz, and PostgreSQL then reads
 * "createdAt" in the session's zone — hours off on a database not set to UTC:
 * in Asia/Shanghai every job with less than eight hours to live counted as
 * expired, so behind a backlog of expired jobs a fresh one waited until the
 * whole backlog was swept; west of UTC an expired job counted as live.
 */
export async function findLivePendingAgentJobId(
  tx: { $queryRaw: typeof prisma.$queryRaw },
  serverId: string,
): Promise<string | undefined> {
  const live = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "server_agent_jobs"
    WHERE "serverId" = ${serverId} AND status = 'PENDING'
      AND "createdAt" + ("timeoutMs" + ${AGENT_PENDING_GRACE_MS}) * interval '1 millisecond' > ${DB_UTC_NOW}
    ORDER BY "createdAt" ASC
    LIMIT 1`;
  return live[0]?.id;
}

type AgentJobClaim =
  | { status: "invalid_credential" }
  | { status: "suspended" }
  | { status: "draining" }
  | { status: "idle" }
  | { status: "claimed"; job: ServerAgentJob };

// compat(remove by 2027-03-31): existing two-argument callers consume a nullable job.
export function claimNextServerAgentJob(serverId: string, authenticatedHash: string): Promise<ServerAgentJob | null>;
export function claimNextServerAgentJob(serverId: string, authenticatedHash: string, options: { includeStatus: true }): Promise<AgentJobClaim>;
export async function claimNextServerAgentJob(serverId: string, authenticatedHash: string, options?: { includeStatus: true }) {
  const result = await prisma.$transaction(async (tx): Promise<AgentJobClaim> => {
    const [identity] = await tx.$queryRaw<{ suspended: boolean }[]>`
      SELECT NOT enabled OR EXISTS (
        SELECT 1 FROM teams WHERE id = servers."teamId" AND "deletedAt" IS NOT NULL
      ) AS suspended
      FROM servers WHERE id = ${serverId} AND "managementMode" = 'AGENT' AND "agentTokenHash" = ${authenticatedHash}
      FOR SHARE`;
    if (!identity) return { status: "invalid_credential" };
    if (identity.suspended) return { status: "suspended" };
    if (await isAgentDraining(tx, serverId)) return { status: "draining" };
    const now = new Date();
    await tx.serverAgentJob.updateMany({
      where: {
        serverId,
        status: "CLAIMED",
        outcomeResolvedAt: null,
        AND: claimCredentialWhere(authenticatedHash),
        OR: [
          { leaseExpiresAt: { lt: now } },
          {
            leaseExpiresAt: null,
            claimedAt: { lt: new Date(now.getTime() - AGENT_LEGACY_CLAIMED_STALE_MS) },
          },
        ],
      },
      // An expired lease means the control plane lost contact, not that the
      // remote process stopped (an Agent blocked on a slow request keeps
      // running its command). Record a cancellation REQUEST — no completedAt —
      // so a live Agent stops the process and acknowledges via its next
      // heartbeat, and nobody reads this as a finished job and runs it again.
      data: {
        status: "CANCELLED",
        stderr: "Agent job lease expired; awaiting Agent cancellation acknowledgement",
        exitCode: 124,
        completedAt: null,
        leaseExpiresAt: null,
      },
    });
    // The caller waits for its job for the job's own timeout and a little grace, then cancels it; a PENDING job older
    // than that outlived a caller that could not (the hub restarted, the database was away). An Agent back from a
    // long outage must not run such a job hours later with nobody waiting for the result.
    let next = await tx.serverAgentJob.findFirst({
      where: { serverId, status: "PENDING" },
      orderBy: { createdAt: "asc" },
    });
    for (let skipped = 0; next && now.getTime() - next.createdAt.getTime() > next.timeoutMs + AGENT_PENDING_GRACE_MS && skipped < AGENT_STALE_PENDING_SWEEP; skipped += 1) {
      await tx.serverAgentJob.updateMany({
        where: { id: next.id, status: "PENDING" },
        data: { status: "CANCELLED", stderr: "Agent job expired before an Agent claimed it", exitCode: 124, completedAt: now, leaseExpiresAt: null },
      });
      next = await tx.serverAgentJob.findFirst({
        where: { serverId, status: "PENDING" },
        orderBy: { createdAt: "asc" },
      });
    }
    // A bounded sweep may leave another expired row at its head. Never claim
    // it merely because the sweep budget ran out — but do not make a fresh job
    // wait one poll per stale row either: skip past the backlog to the first
    // job that can still run; the next polls keep sweeping the rest.
    if (next && Date.now() - next.createdAt.getTime() > next.timeoutMs + AGENT_PENDING_GRACE_MS) {
      const liveId = await findLivePendingAgentJobId(tx, serverId);
      next = liveId ? await tx.serverAgentJob.findFirst({ where: { id: liveId, status: "PENDING" } }) : null;
    }
    if (!next || Date.now() - next.createdAt.getTime() > next.timeoutMs + AGENT_PENDING_GRACE_MS) return { status: "idle" };
    if (next.commandTargetId) {
      const target = await tx.commandTarget.findUnique({
        where: { id: next.commandTargetId, serverId, status: "RUNNING", commandRequest: { status: "RUNNING", executionEpoch: agentAttemptEpoch(next.id) } },
        select: { commandRequest: { select: {
          requesterId: true, teamId: true,
          approvals: { where: { approved: true }, select: { id: true }, take: 1 },
        } } },
      });
      // A fresh Agent poll can arrive long after the executor originally
      // authorized the command. Resolve the creator against this customer's
      // current grants, on the same connection that will commit the claim.
      const request = target?.commandRequest;
      const authorization = request && await assertRequesterMayExecuteCommand(request.requesterId, request.teamId, serverId, {
        requireExecutePermission: request.approvals.length === 0, db: tx,
      });
      if (!authorization?.ok) {
        const stderr = authorization ? agentDispatchDenialText(authorization.reason) : "Command target is no longer runnable";
        await tx.serverAgentJob.updateMany({
          where: { id: next.id, status: "PENDING" },
          data: { status: request ? "FAILED" : "CANCELLED", exitCode: request ? 255 : 130, stderr, completedAt: now },
        });
        return { status: "idle" };
      }
    }
    const claimed = await tx.serverAgentJob.updateMany({
      where: { id: next.id, status: "PENDING", createdAt: { gte: new Date(Date.now() - next.timeoutMs - AGENT_PENDING_GRACE_MS) }, timeoutMs: next.timeoutMs },
      data: {
        status: "CLAIMED",
        claimedAt: now,
        // Verified above under the row lock: only this credential can report the job.
        claimTokenHash: authenticatedHash,
        leaseExpiresAt: new Date(now.getTime() + AGENT_JOB_HEARTBEAT_MS),
      },
    });
    if (claimed.count !== 1) return { status: "idle" };
    if (next.commandTargetId) {
      const dispatched = await tx.commandTarget.updateMany({
        where: { id: next.commandTargetId, serverId, status: "RUNNING", commandRequest: { status: "RUNNING", executionEpoch: agentAttemptEpoch(next.id) } },
        data: { executionChannel: "AGENT", outcomeUnknown: true },
      });
      if (!dispatched.count) {
        await tx.serverAgentJob.update({
          where: { id: next.id },
          data: { status: "CANCELLED", exitCode: 130, stderr: "Cancelled before Agent dispatch", completedAt: now, leaseExpiresAt: null },
        });
        return { status: "idle" };
      }
    }
    return { status: "claimed", job: next };
  });
  if (options?.includeStatus) return result;
  return result.status === "claimed" ? result.job : null;
}
