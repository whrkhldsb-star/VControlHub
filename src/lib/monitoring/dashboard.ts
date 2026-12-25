import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import {
  activeCustomerTeamWhere, imageTeamWhere, isGlobalTeamManager, liveCustomerRowsWhere,
  serverProfileTeamWhere, serverTeamWhere,
} from "@/lib/auth/team-scope";
import { listRecentAuditLogs } from "@/lib/audit/service";
import { appTimeZoneDateKey } from "@/lib/datetime/time-zone";
import { prisma } from "@/lib/db";

export async function dashboardStats(session: SessionPayload) {
  const activeTeamScope = activeCustomerTeamWhere(session);
  const serverScope = serverTeamWhere(session);
  const canReadBackups = sessionHasPermission(session, "backup:read");
  const [recentAuditLogs, activeScheduledTasks, enabledAlertRuleCount, projectBackups, vpsBackups, serversWithMonthlyCost, editableServerCount] =
    await Promise.all([
      sessionHasPermission(session, "audit:read") ? listRecentAuditLogs(session, 5) : [],
      sessionHasPermission(session, "command:read")
        ? prisma.scheduledTask.count({ where: { status: "ACTIVE", ...activeTeamScope } }) : 0,
      sessionHasPermission(session, "notification:manage")
        ? prisma.alertRule.count({ where: { enabled: true, ...activeTeamScope } }).catch(() => null) : null,
      canReadBackups
        ? prisma.backupSchedule.count({ where: isGlobalTeamManager(session) ? liveCustomerRowsWhere() : activeTeamScope }).catch(() => 0) : 0,
      canReadBackups
        ? prisma.vpsBackupSchedule.count({ where: { server: serverScope } }).catch(() => 0) : 0,
      // Servers with a monthly cost, for the setup step that asks for one. An editor without cost:read fills the cost
      // in on the profiles it may edit, so it counts those: the step completes for it as well.
      sessionHasPermission(session, "cost:read")
        ? prisma.server.count({ where: { ...serverScope, costMonthlyAmount: { gt: 0 } } }).catch(() => 0)
        : sessionHasPermission(session, "server:write")
          ? prisma.server.count({ where: { AND: [serverProfileTeamWhere(session), { costMonthlyAmount: { gt: 0 } }] } }).catch(() => 0)
          : 0,
      // Where a monthly cost can be filled in: the servers whose profile this account may edit.
      sessionHasPermission(session, "server:write")
        ? prisma.server.count({ where: serverProfileTeamWhere(session) }).catch(() => null) : null,
    ]);
  return {
    recentAuditLogs, activeScheduledTasks, enabledAlertRuleCount, serversWithMonthlyCost, editableServerCount,
    backupScheduleCount: projectBackups + vpsBackups,
  };
}

const ANALYTICS_PAGE_SIZE = 5000;

async function forEachAnalyticsPage<T extends { id: string }>(
  fetchPage: (cursor?: string) => Promise<T[]>,
  consume: (row: T) => void,
) {
  let cursor: string | undefined;
  for (;;) {
    const page = await fetchPage(cursor);
    for (const row of page) consume(row);
    if (page.length < ANALYTICS_PAGE_SIZE) return;
    const nextCursor = page.at(-1)?.id;
    if (!nextCursor || nextCursor === cursor) {
      throw new Error("Analytics pagination did not advance");
    }
    cursor = nextCursor;
  }
}

export async function imageUploadTrend(session: SessionPayload, since: Date, allOwners: boolean) {
  const dayBuckets = new Map<string, { count: number; size: number }>();
  await forEachAnalyticsPage(
    (cursor) =>
      prisma.imageUpload.findMany({
        where: {
          createdAt: { gte: since },
          ...imageTeamWhere(session),
          ...liveCustomerRowsWhere(),
          ...(allOwners ? {} : { userId: session.userId }),
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: ANALYTICS_PAGE_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: { id: true, sizeBytes: true, createdAt: true },
      }),
    (image) => {
      const day = appTimeZoneDateKey(image.createdAt);
      if (!dayBuckets.has(day)) {
        dayBuckets.set(day, { count: 0, size: 0 });
      }
      const bucket = dayBuckets.get(day)!;
      bucket.count++;
      bucket.size += image.sizeBytes;
    },
  );
  return Array.from(dayBuckets.entries()).map(
    ([date, data]) => ({ date, ...data }),
  );
}
