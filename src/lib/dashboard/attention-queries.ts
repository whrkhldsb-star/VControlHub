import { manualRunPrefix } from "@/lib/command/approval-identity";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { activeCustomerTeamWhere, isGlobalTeamManager, rawServerScope, seesAllCustomers, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { canViewerReadCommandBody, isCommandDerivedTitle, resolveCommandBodyOwners } from "@/lib/audit/command-title";
import { maySelfReviewCommands } from "@/lib/command/review-scope";
import { getApprovalPolicySettings } from "@/lib/command/approval-policy-settings";
import { summarizeRecentFailures } from "@/lib/operation-task/recent-failures";
import { incidentUrl } from "@/lib/notification/settled";
import { FAILED_TASK_WINDOW_MS } from "./attention";

export async function openIncidentSummary(session: TeamSession) {
  const teamId = session.currentTeamId;
  if (!teamId && !seesAllCustomers(session)) return { count: 0, latest: undefined };
  // What the check counts is what the account can act on. A customer also sees the incidents a platform
  // rule raised on its servers, but only the platform may acknowledge those (acknowledgeAlertIncident):
  // counted here they were a red "needs attention" that no button on the alerts page could clear.
  const platformRule = isGlobalTeamManager(session) ? Prisma.sql` OR r."teamId" IS NULL` : Prisma.empty;
  const scope = teamId ? Prisma.sql`AND (
    (i."serverId" IS NULL AND r."teamId" = ${teamId}) OR
    ((r."teamId" = ${teamId}${platformRule}) AND EXISTS (
      SELECT 1 FROM servers s WHERE s.id = i."serverId" AND (${rawServerScope(session, "canRead")})
    ))
  )` : Prisma.empty;
  const [latest] = await prisma.$queryRaw<{ count: number; serverIds: (string | null)[]; id: string; title: string; metric: string; serverName: string }[]>`
    SELECT count(*) OVER ()::int AS count, array_agg(i."serverId") OVER () AS "serverIds", i.id, i.title, i.metric, i."serverName"
    FROM alert_incidents i LEFT JOIN alert_rules r ON r.id = i."ruleId"
    WHERE i.status = 'OPEN' ${scope}
    AND NOT EXISTS (SELECT 1 FROM teams owner WHERE owner.id = r."teamId" AND owner."deletedAt" IS NOT NULL)
    AND (i."serverId" IS NULL OR EXISTS (SELECT 1 FROM servers s WHERE s.id = i."serverId" AND (${rawServerScope(session, "canRead")})))
    ORDER BY i."createdAt" DESC, i.id LIMIT 1
  `;
  // The server of each open alert lets the dashboard count an offline server and its alert as one matter.
  return { count: latest?.count ?? 0, latest, serverIds: latest?.serverIds ?? [], href: latest ? incidentUrl(latest.id) : undefined };
}

/**
 * Failed tasks of the last day, by the task centre's rules (summarizeRecentFailures): the row counts what its failed
 * filter lists. A command's title is shown only to those who may read its body.
 */
export async function failedTaskSummary(session: TeamSession, now: Date) {
  const summary = await summarizeRecentFailures(session, { gte: new Date(now.getTime() - FAILED_TASK_WINDOW_MS), lte: now });
  const { latest } = summary;
  if (latest?.source === "command") {
    const row = await prisma.commandRequest.findFirst({ where: { id: latest.id, ...activeCustomerTeamWhere(session) }, select: commandTitleSelect });
    latest.title = row ? await visibleCommandTitle(row, session) : "";
  }
  return summary;
}

const commandTitleSelect = { id: true, requesterId: true, title: true, command: true, origin: true, idempotencyKey: true } as const;
async function visibleCommandTitle(row: Prisma.CommandRequestGetPayload<{ select: typeof commandTitleSelect }>, session: TeamSession) {
  if (!isCommandDerivedTitle(row.title, row.command)) return row.title;
  return canViewerReadCommandBody(session, (await resolveCommandBodyOwners([row])).get(row.id)) ? row.title : "";
}

export async function dashboardCommands(session: TeamSession) {
  const scope = activeCustomerTeamWhere(session);
  const policies = await getApprovalPolicySettings();
  const pending = { ...scope, status: "PENDING_APPROVAL" as const };
  const review: Prisma.CommandRequestWhereInput = maySelfReviewCommands(session, policies.commandSelfReview) ? pending : {
    AND: [
      pending,
      { requesterId: { not: session.userId } },
      { OR: [{ idempotencyKey: null }, { NOT: { idempotencyKey: { startsWith: escapeLikeLiteral(manualRunPrefix(session.userId)) } } }] },
    ],
  };
  const canReadServers = sessionHasPermission(session, "server:read");
  const orderBy = [{ createdAt: "desc" }, { id: "desc" }] satisfies Prisma.CommandRequestOrderByWithRelationInput[];
  return prisma.$transaction(async tx => {
    const pendingApprovals = await tx.commandRequest.count({ where: pending });
    const reviewCount = await tx.commandRequest.count({ where: review });
    const latest = await tx.commandRequest.findFirst({ where: review, orderBy, select: commandTitleSelect });
    const rows = await tx.commandRequest.findMany({ where: scope, orderBy, take: 5,
      select: { id: true, title: true, command: true, status: true, requesterId: true, teamId: true,
        initiatedByType: true, origin: true, idempotencyKey: true, requester: { select: { id: true, username: true, displayName: true } } } });
    const teams = Map.groupBy(rows, row => row.teamId);
    const counts = canReadServers && rows.length ? await tx.commandTarget.groupBy({
      by: ["commandRequestId"], _count: { _all: true }, where: {
        OR: [...teams].map(([teamId, members]) => ({
          commandRequestId: { in: members.map(row => row.id) }, server: { AND: [serverTeamWhere(session), { teamId }] },
        })),
      },
    }) : [];
    const byRequest = new Map(counts.map(row => [row.commandRequestId, row._count._all]));
    const requests = rows.map(row => {
      const origin = row.origin;
      return {
        ...row,
        origin,
        isAssistantInitiated: origin === "AI_CHAT" || origin === "AI_AUTOMATION",
        targetCount: byRequest.get(row.id) ?? 0,
      };
    });
    return { requests, pendingApprovals, review: { count: reviewCount, latest: latest ? await visibleCommandTitle(latest, session) : null } };
  }, { isolationLevel: "RepeatableRead" });
}
