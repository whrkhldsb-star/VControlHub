import { liveCustomerRowsWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { withSamplingClaim, type SamplingClaim } from "@/lib/monitoring/sampling-claim";
import { renderNotificationFallback } from "@/lib/notification/message";
import { deliveryState, dispatchResolvedNotice, incidentNotice, nextNotifyRetryAt, notifyMaxAttempts } from "./incident-delivery";
import { isNowInAlertSilenceWindow } from "./silence-window";

const logger = createLogger("alert:incidents");
const BATCH = 100;

/**
 * Sends the recoveries again that did not get through. An alert is repeated by each evaluation that still finds its
 * condition; nothing evaluates one that is over, so a channel that was away at that moment said "offline" for good.
 */
export async function retryPendingRecoveries(options: { ruleTeamWhere?: Record<string, unknown>; claim?: SamplingClaim } = {}): Promise<void> {
  const now = new Date();
  const due = await prisma.alertIncident.findMany({
    where: {
      status: "RESOLVED", nextNotifyAt: { lte: now },
      rule: { AND: [options.ruleTeamWhere ?? {}, liveCustomerRowsWhere(), { enabled: true }] },
    },
    include: { rule: true },
    orderBy: { nextNotifyAt: "asc" },
    take: BATCH,
  });
  if (due.length === 0) return;
  const maxAttempts = await notifyMaxAttempts();
  for (const incident of due) {
    options.claim?.signal.throwIfAborted();
    const { rule, resolvedAt } = incident;
    if (!resolvedAt || isNowInAlertSilenceWindow(rule.silenceWindows)) continue;
    const attempt = incident.notifyAttempts + 1;
    // Opened again in the meantime, it is another round with a delivery of its own.
    const round = { id: incident.id, status: "RESOLVED" as const, resolvedAt };
    const claimed = await withSamplingClaim(options.claim, (tx) => tx.alertIncident.updateMany({
      where: { ...round, notifyAttempts: incident.notifyAttempts, nextNotifyAt: incident.nextNotifyAt },
      data: { notifyAttempts: attempt, nextNotifyAt: nextNotifyRetryAt(now, attempt) },
    }));
    if (claimed.count === 0) continue;
    const dispatch = await dispatchResolvedNotice({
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
