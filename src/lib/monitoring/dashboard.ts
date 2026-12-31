import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import {
  activeCustomerTeamWhere, rawActiveCustomerScope,
  serverProfileTeamWhere, serverTeamWhere,
} from "@/lib/auth/team-scope";
import { listRecentAuditLogs } from "@/lib/audit/service";
import { Prisma } from "@prisma/client";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";
import { prisma } from "@/lib/db";

export async function dashboardStats(session: SessionPayload) {
  const activeTeamScope = activeCustomerTeamWhere(session);
  const serverScope = serverTeamWhere(session);
  const [recentAuditLogs, activeScheduledTasks, enabledAlertRuleCount, serversWithMonthlyCost, editableServerCount] =
    await Promise.all([
      sessionHasPermission(session, "audit:read") ? listRecentAuditLogs(session, 5) : [],
      sessionHasPermission(session, "command:read")
        ? prisma.scheduledTask.count({ where: { status: "ACTIVE", ...activeTeamScope } }) : 0,
      sessionHasPermission(session, "notification:manage")
        ? prisma.alertRule.count({ where: { enabled: true, ...activeTeamScope } }).catch(() => null) : null,
      // Servers with a monthly cost, for the setup step that asks for one. An editor without cost:read fills the cost
      // in on the profiles it may edit, so it counts those: the step completes for it as well.
      sessionHasPermission(session, "cost:read")
        ? prisma.server.count({ where: { ...serverScope, costMonthlyAmount: { gt: 0 } } }).catch(() => null)
        : sessionHasPermission(session, "server:write")
          ? prisma.server.count({ where: { AND: [serverProfileTeamWhere(session), { costMonthlyAmount: { gt: 0 } }] } }).catch(() => null)
          : 0,
      // Where a monthly cost can be filled in: the servers whose profile this account may edit.
      sessionHasPermission(session, "server:write")
        ? prisma.server.count({ where: serverProfileTeamWhere(session) }).catch(() => null) : null,
    ]);
  return {
    recentAuditLogs, activeScheduledTasks, enabledAlertRuleCount, serversWithMonthlyCost, editableServerCount,
  };
}

export async function imageUploadTrend(session: SessionPayload, since: Date, allOwners: boolean, asOf = new Date()) {
  return prisma.$queryRaw<Array<{ date: string; count: number; size: number }>>`
    SELECT to_char(i."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TIME_ZONE}, 'YYYY-MM-DD') AS date,
           count(*)::int AS count, sum(i."sizeBytes")::float8 AS size
    FROM image_uploads i
    WHERE i."createdAt" BETWEEN ${since} AND ${asOf}
      AND ${rawActiveCustomerScope(session, Prisma.sql`i."teamId"`)}
      ${allOwners ? Prisma.empty : Prisma.sql`AND i."userId" = ${session.userId}`}
    GROUP BY 1 ORDER BY 1`;
}
