import { Prisma } from "@prisma/client";
import { liveCustomerRowsWhere, rawActiveCustomerScope, rawServerScope, seesAllCustomers, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { withSamplingClaim, type SamplingClaim } from "@/lib/monitoring/sampling-claim";
import { renderNotificationFallback } from "@/lib/notification/message";
import { configurationDigest } from "./channel-grants";
import { deliveryState, dispatchResolvedNotice, incidentNotice, nextNotifyRetryAt, notifyMaxAttempts } from "./incident-delivery";
import { liveIncidentTarget } from "./incident-retention";
import { isNowInAlertSilenceWindow } from "./silence-window";

const logger = createLogger("alert:incidents");
const BATCH = 100;

/**
 * Sends the recoveries again that did not get through. An alert is repeated by each evaluation that still finds its
 * condition; nothing evaluates one that is over, so a channel that was away at that moment said "offline" for good.
 */
export async function retryPendingRecoveries(options: {
  rules?: { id: string; silenceWindows: string[] }[];
  ruleTeamWhere?: Record<string, unknown>;
  session?: TeamSession;
  claim?: SamplingClaim;
} = {}): Promise<void> {
  const now = new Date();
  const ruleScope = { AND: [options.ruleTeamWhere ?? {}, liveCustomerRowsWhere(), { enabled: true }] };
  const rules = options.rules ?? await prisma.alertRule.findMany({ where: ruleScope, select: { id: true, silenceWindows: true } });
  const eligible = rules.filter(rule => !isNowInAlertSilenceWindow(rule.silenceWindows, now)).map(rule => rule.id);
  if (!eligible.length) return;
  // Filter before LIMIT. Muted rules and obsolete targets must not spend another customer's retry budget.
  const manualScope = options.session && !seesAllCustomers(options.session)
    ? Prisma.sql`AND ${rawActiveCustomerScope(options.session, Prisma.sql`r."teamId"`)}
        AND (i."serverId" IS NULL OR EXISTS (SELECT 1 FROM servers s WHERE s.id = i."serverId" AND ${rawServerScope(options.session, "canRead")}))`
    : Prisma.empty;
  const target = Prisma.sql`r.id = i."ruleId" AND ${liveIncidentTarget} ${manualScope}`;
  const ids = await prisma.$queryRaw<{ id: string }[]>`
    SELECT i.id FROM alert_incidents i, alert_rules r
    WHERE i.status = 'RESOLVED' AND i."resolvedAt" IS NOT NULL AND i."nextNotifyAt" <= ${now}
      AND i."ruleId" = ANY(${eligible}::text[]) AND ${target}
    ORDER BY i."nextNotifyAt", i.id LIMIT ${BATCH}`;
  if (!ids.length) return;
  const due = await prisma.alertIncident.findMany({
    where: {
      id: { in: ids.map(row => row.id) },
      status: "RESOLVED", nextNotifyAt: { lte: now },
      rule: ruleScope,
    },
    include: { rule: true },
    orderBy: { nextNotifyAt: "asc" },
  });
  if (due.length === 0) return;
  const maxAttempts = await notifyMaxAttempts();
  for (const incident of due) {
    options.claim?.signal.throwIfAborted();
    const { rule, resolvedAt } = incident;
    const attemptedAt = new Date();
    if (!resolvedAt || isNowInAlertSilenceWindow(rule.silenceWindows, attemptedAt)) continue;
    const attempt = incident.notifyAttempts + 1;
    // The previous send may have waited on a channel. Recheck access and ownership in the claim itself.
    const round = { id: incident.id, createdAt: incident.createdAt, status: "RESOLVED" as const, resolvedAt };
    const claimed = await withSamplingClaim(options.claim, (tx) => tx.$executeRaw`
      UPDATE alert_incidents i SET "notifyAttempts" = ${attempt}, "nextNotifyAt" = ${nextNotifyRetryAt(attemptedAt, attempt)},
        "updatedAt" = (now() AT TIME ZONE 'UTC')
      FROM alert_rules r WHERE ${target} AND r.id = ${rule.id} AND r."updatedAt" = ${rule.updatedAt}
        AND r."teamId" IS NOT DISTINCT FROM ${rule.teamId} AND i."serverId" IS NOT DISTINCT FROM ${incident.serverId}
        AND i.id = ${incident.id} AND i."createdAt" = ${incident.createdAt} AND i.status = 'RESOLVED' AND i."resolvedAt" = ${resolvedAt}
        AND i."notifyAttempts" = ${incident.notifyAttempts} AND i."nextNotifyAt" = ${incident.nextNotifyAt}`);
    if (claimed === 0) continue;
    const dispatch = await dispatchResolvedNotice({
      evaluation: { version: configurationDigest(rule), sampledAt: resolvedAt, claim: options.claim },
      ruleId: incident.ruleId, ruleName: rule.name, serverId: incident.serverId, metric: incident.metric,
      ...renderNotificationFallback(incidentNotice("resolved", { ...incident, ruleName: rule.name })),
      notifyChannels: incident.pendingNotifyChannels, webhookUrl: rule.webhookUrl, onCallUserIds: rule.onCallUserIds, teamId: rule.teamId,
    }, incident, resolvedAt, attempt);
    await withSamplingClaim(options.claim, (tx) => tx.alertIncident.updateMany({
      where: { ...round, notifyAttempts: attempt },
      data: deliveryState(attemptedAt, attempt, dispatch, maxAttempts),
    }));
    if (dispatch.failed.length > 0) logger.warn("alert recovery not delivered yet", { incidentId: incident.id, attempt, failed: dispatch.failed });
  }
}
