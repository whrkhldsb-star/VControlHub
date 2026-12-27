import { Prisma } from "@prisma/client";
import { liveCustomerRowsWhere, rawServerScope, seesAllCustomers, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { withSamplingClaim, type SamplingClaim } from "@/lib/monitoring/sampling-claim";
import { renderNotificationFallback } from "@/lib/notification/message";
import { configurationDigest } from "./channel-grants";
import { deliveryState, dispatchResolvedNotice, incidentNotice, nextNotifyRetryAt, notifyMaxAttempts } from "./incident-delivery";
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
  // Filter before LIMIT. A full page of muted recoveries could block every other customer's retries indefinitely.
  const hostScope = options.session && !seesAllCustomers(options.session)
    ? Prisma.sql`AND (i."serverId" IS NULL OR EXISTS (SELECT 1 FROM servers s WHERE s.id = i."serverId" AND ${rawServerScope(options.session, "canRead")}))`
    : Prisma.empty;
  const ids = await prisma.$queryRaw<{ id: string }[]>`
    SELECT i.id FROM alert_incidents i
    WHERE i.status = 'RESOLVED' AND i."resolvedAt" IS NOT NULL AND i."nextNotifyAt" <= ${now}
      AND i."ruleId" = ANY(${eligible}::text[]) ${hostScope}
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
    if (!resolvedAt || isNowInAlertSilenceWindow(rule.silenceWindows)) continue;
    const attempt = incident.notifyAttempts + 1;
    // Opened again in the meantime, it is another round with a delivery of its own.
    const round = { id: incident.id, createdAt: incident.createdAt, status: "RESOLVED" as const, resolvedAt };
    const claimed = await withSamplingClaim(options.claim, (tx) => tx.alertIncident.updateMany({
      where: { ...round, notifyAttempts: incident.notifyAttempts, nextNotifyAt: incident.nextNotifyAt },
      data: { notifyAttempts: attempt, nextNotifyAt: nextNotifyRetryAt(now, attempt) },
    }));
    if (claimed.count === 0) continue;
    const dispatch = await dispatchResolvedNotice({
      evaluation: { version: configurationDigest(rule), sampledAt: resolvedAt, claim: options.claim },
      ruleId: incident.ruleId, ruleName: rule.name, serverId: incident.serverId, metric: incident.metric,
      ...renderNotificationFallback(incidentNotice("resolved", { ...incident, ruleName: rule.name })),
      notifyChannels: incident.pendingNotifyChannels, webhookUrl: rule.webhookUrl, onCallUserIds: rule.onCallUserIds, teamId: rule.teamId,
    }, incident, resolvedAt, attempt);
    await withSamplingClaim(options.claim, (tx) => tx.alertIncident.updateMany({
      where: { ...round, notifyAttempts: attempt },
      data: deliveryState(now, attempt, dispatch, maxAttempts),
    }));
    if (dispatch.failed.length > 0) logger.warn("alert recovery not delivered yet", { incidentId: incident.id, attempt, failed: dispatch.failed });
  }
}
