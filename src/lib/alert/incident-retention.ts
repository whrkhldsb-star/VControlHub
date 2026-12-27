import { Prisma } from "@prisma/client";
import { rawLiveCustomerScope } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { intentKey } from "./delivery-intent";

/** Shared with orphan resolution. The incident is i, its current rule is r. */
export const liveIncidentTarget = Prisma.sql`r.enabled AND r.metric = i.metric
  AND ${rawLiveCustomerScope(Prisma.sql`r."teamId"`)}
  AND (i."serverId" IS NULL OR (
    (cardinality(r."serverIds") = 0 OR i."serverId" = ANY(r."serverIds"))
    AND NOT (i."serverId" = ANY(r."excludedServerIds"))
    AND EXISTS (SELECT 1 FROM servers s WHERE s.id = i."serverId" AND s.enabled
      AND ${rawLiveCustomerScope(Prisma.sql`s."teamId"`)} AND (r."teamId" IS NULL OR r."teamId" = s."teamId"))))`;

function expiredIncident(before: Date) {
  // A resolved alert can still owe a recovery or suppress a repeat. A rule that no longer
  // watches this host cannot retry, but give a delivery already claimed its full retry window.
  return Prisma.sql`i."ruleId" = r.id AND i.status = 'RESOLVED' AND i."resolvedAt" < ${before}
    AND (i."nextNotifyAt" IS NULL OR i."nextNotifyAt" <= (now() AT TIME ZONE 'UTC'))
    AND NOT ((${liveIncidentTarget}) AND (i."nextNotifyAt" IS NOT NULL OR
      i."lastNotifiedAt" IS NOT NULL AND i."lastNotifiedAt" + make_interval(mins => r."cooldownMinutes") > (now() AT TIME ZONE 'UTC')))`;
}

export function findExpiredIncidents(before: Date, take: number) {
  return prisma.$queryRaw<{ id: string }[]>`SELECT i.id FROM alert_incidents i, alert_rules r
    WHERE ${expiredIncident(before)} ORDER BY i."resolvedAt", i.id LIMIT ${take}`;
}

export function removeExpiredIncidents(ids: string[], before: Date) {
  return prisma.$transaction(async tx => {
    const deleted = await tx.$queryRaw<{ id: string; ruleId: string }[]>`
      DELETE FROM alert_incidents i USING alert_rules r
      WHERE i.id = ANY(${ids}::text[]) AND ${expiredIncident(before)}
      RETURNING i.id, i."ruleId"`;
    if (deleted.length) {
      const keys = deleted.map(row => intentKey(row.ruleId, row.id));
      await tx.$executeRaw`DELETE FROM settings WHERE key LIKE 'alerts.intent.%'
        AND regexp_replace(key, '[.]inbox[.][0-9a-f]{64}$', '') = ANY(${keys}::text[])`;
    }
    return { count: deleted.length };
  });
}
