import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { writeAuditLog } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ConflictError, ForbiddenError, NotFoundError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { AGENT_FRESH_MS } from "@/lib/ssh/agent-transport";
import { awaitingReceiptWhere, receiptCredential } from "./job-receipts";

export const RELEASED_AGENT_JOB_STDERR = "Released by an administrator; remote outcome unknown";

/** Work the current Agent stopped reporting: asked to stop and never acknowledged, or no longer heartbeated. */
function silentWork(now: Date): Prisma.ServerAgentJobWhereInput[] {
  return [
    { status: "CANCELLED", completedAt: null },
    { status: "CLAIMED", leaseExpiresAt: { lt: now } },
    { status: "CLAIMED", leaseExpiresAt: null, claimedAt: { lt: new Date(now.getTime() - AGENT_FRESH_MS) } },
  ];
}

/**
 * Jobs the current Agent will never report (a claim reply it never received, a journal lost with its disk)
 * hold up its handover and the server's deletion for as long as it keeps polling. The first call answers 409
 * with their count and the digest of their ids. An administrator who checked that their commands no longer run
 * confirms that digest: the jobs then stop waiting for a receipt. Nothing records one for them, so command
 * recovery and the waiting caller still read an unknown outcome, and a report the Agent sends later is kept.
 */
export async function resolveUnknownOutcomeAgentJobs(
  serverId: string, session: SessionPayload, options: { remoteWorkStopped?: boolean; confirmDigest?: string },
) {
  if (!sessionHasPermission(session, "server:write")) {
    throw new ForbiddenError(apiCopy("apiCopy.insufficient.permissions.37e6815b"));
  }
  return prisma.$transaction(async tx => {
    // Claims and receipts hold the server row FOR SHARE, credential switches FOR UPDATE: the jobs released are
    // exactly the ones reviewed.
    await tx.$queryRaw`SELECT id FROM servers WHERE id = ${serverId} FOR UPDATE`;
    const server = await tx.server.findUnique({
      where: { id: serverId, ...serverTeamWhere(session, "manage") },
      select: { teamId: true, managementMode: true, agentTokenHash: true },
    });
    if (!server) throw new NotFoundError(t("backend.server.nodeNotFound"));
    const credential = receiptCredential(server);
    if (!credential) return { serverId, releasedJobs: 0 };
    const stuck = await tx.serverAgentJob.findMany({
      where: { ...awaitingReceiptWhere(serverId, credential), AND: { OR: silentWork(new Date()) } },
      select: { id: true },
    });
    const jobIds = stuck.map(job => job.id).sort();
    if (jobIds.length === 0) return { serverId, releasedJobs: 0 };
    const confirmDigest = createHash("sha256").update(JSON.stringify(jobIds)).digest("hex");
    if (options.remoteWorkStopped !== true || options.confirmDigest !== confirmDigest) {
      const count = jobIds.length;
      throw new ConflictError(t("backend.server.deletionBlocker.unfinishedAgentJobs", { count }), { count, confirmDigest }, "CONFLICT");
    }
    const released = await tx.serverAgentJob.updateMany({
      where: { ...awaitingReceiptWhere(serverId, credential), id: { in: jobIds } },
      data: { status: "CANCELLED", completedAt: null, leaseExpiresAt: null, outcomeResolvedAt: new Date(), stderr: RELEASED_AGENT_JOB_STDERR },
    });
    await writeAuditLog({
      actorType: "USER", actorId: session.userId, action: "server.update", severity: "CRITICAL", teamId: server.teamId,
      detail: { serverId, operation: "resolve-unknown-outcome-agent-jobs", jobIds, releasedJobs: released.count },
    }, tx);
    return { serverId, releasedJobs: released.count };
  });
}
