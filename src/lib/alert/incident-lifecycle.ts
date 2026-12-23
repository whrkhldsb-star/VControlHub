import { Prisma, type AlertIncident } from "@prisma/client";
import { isUniqueViolation, prisma } from "@/lib/db";
import { isNowInAlertSilenceWindow } from "./silence-window";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { createLogger } from "@/lib/logging";
import { auditSystemAction } from "@/lib/auth/audit-log";
import { checkSamplingClaim, withSamplingClaim } from "@/lib/monitoring/sampling-claim";
import { currentDeliveryChannels, encodeDeliveryIntent, intentKey, type DeliveryTarget } from "./delivery-intent";
import {
  deliveryState,
  dispatchFiredNotice,
  dispatchResolvedNotice,
  initialDeliveryState,
  notifyMaxAttempts,
  retryPendingIncidentDelivery,
  type AlertFireInput,
  type AlertResolutionInput,
} from "./incident-delivery";
import { queueIncidentRemediation } from "./remediation";
import { channelsOfOpening, openingPushes, rememberOpening, repeatPushLimit } from "./repeat-openings";

const logger = createLogger("alert:incidents");

export function buildAlertFingerprint(ruleId: string, serverId: string | null, metric: string): string {
  return `${ruleId}::${serverId ?? "fleet"}::${metric}`;
}

/** Keep the source sample watermark and the routing digest in the same commit as the incident.
 * An escalation replaces the digest, while an ordinary refresh only advances the watermark.
 */
class OlderSample extends Error {}
async function recordSample(tx: Prisma.TransactionClient, target: DeliveryTarget, id: string, opening = false) {
  if (!target.evaluation) return;
  const { version, sampledAt } = target.evaluation;
  const key = intentKey(target.ruleId, id);
  const count = await tx.$executeRaw`INSERT INTO settings (key, value, "updatedAt") VALUES (${key}, ${opening ? encodeDeliveryIntent(version) : ""}, ${sampledAt})
    ON CONFLICT (key) DO UPDATE SET value = ${opening ? Prisma.sql`EXCLUDED.value` : Prisma.sql`settings.value`},
      "updatedAt" = EXCLUDED."updatedAt" WHERE settings."updatedAt" <= EXCLUDED."updatedAt"`;
  if (count !== 1) throw new OlderSample();
}

function incidentWrite<T>(target: DeliveryTarget, write: (tx: Prisma.TransactionClient) => Promise<T | null>) {
  return prisma.$transaction(async (tx) => {
    if (target.evaluation && !await currentDeliveryChannels(tx, target)) return null;
    const result = await write(tx);
    await checkSamplingClaim(tx, target.evaluation?.claim);
    return result;
  }).catch((error: unknown) => {
    if (error instanceof OlderSample) return null;
    throw error;
  });
}

async function saveOpening(input: AlertFireInput, now: Date, write: (tx: Prisma.TransactionClient) => Promise<AlertIncident | null>) {
  return incidentWrite(input, async (tx) => {
    if (isNowInAlertSilenceWindow(input.silenceWindows ?? [])) return null;
    const row = await write(tx);
    if (row) {
      await recordSample(tx, input, row.id, true);
      await queueIncidentRemediation(tx, input, row.id, now);
    }
    return row;
  });
}

function refreshIncident(existing: AlertIncident, input: AlertFireInput) {
  return incidentWrite(input, async (tx) => {
    const res = await tx.alertIncident.updateMany({
      where: { id: existing.id, createdAt: existing.createdAt, status: { in: ["OPEN", "ACKNOWLEDGED"] } },
      data: { value: input.value, operator: input.operator, threshold: input.threshold, title: input.title, message: input.message, serverName: input.serverName },
    });
    if (!res.count) return null;
    await recordSample(tx, input, existing.id);
    return true;
  });
}

/** Lost the reopen race: the winner notifies; this caller reports no fire. */
async function alreadyReopened(id: string) {
  const current = await prisma.alertIncident.findUnique({ where: { id }, select: { level: true } });
  return { incidentId: id, created: false, fired: false, notified: false, level: current?.level ?? 1 };
}

/** Open an incident and queue its remediation, or refresh its value and retry pending channels. */
export async function openOrRefreshAlertIncident(input: AlertFireInput): Promise<{
  incidentId: string | null;
  created: boolean;
  /**
   * True only when an incident was opened or re-opened this pass (the dispatch
   * path was reached). Independent of whether any channel actually delivered —
   * callers use this to stamp `lastTriggeredAt` even when notification fails.
   */
  fired: boolean;
  notified: boolean;
  level: number;
  /** Channels that actually accepted the message. */
  deliveredChannels?: string[];
  /** Configured channels that failed, so the UI can show "notify failed". */
  failedChannels?: { channel: string; error: string }[];
}> {
  const fingerprint = buildAlertFingerprint(input.ruleId, input.serverId, input.metric);
  const existing = await prisma.alertIncident.findUnique({ where: { fingerprint } });
  const opensAgain = Boolean(existing && (existing.status === "RESOLVED" || input.again));
  // A new opening must have its own stamp even with a fixed clock, or a
  // resolve/reopen within one millisecond could reuse the old delivery key.
  const now = existing && opensAgain
    ? new Date(Math.max(Date.now(), (existing.createdAt?.getTime() ?? 0) + 1, (existing.lastNotifiedAt?.getTime() ?? 0) + 1))
    : new Date();

  if (existing && !opensAgain) {
    if (!await refreshIncident(existing, input)) return alreadyReopened(existing.id);
    const retry = await retryPendingIncidentDelivery(existing, input, now);
    return {
      incidentId: existing.id,
      created: false,
      fired: false,
      notified: retry.delivered.length > 0,
      level: existing.level,
      ...(retry.attempted ? { deliveredChannels: retry.delivered, failedChannels: retry.failed } : {}),
    };
  }

  // Per-fingerprint cooldown after RESOLVED: avoid immediate re-fire spam while
  // the metric stays over threshold. Multi-host isolation is preserved because
  // fingerprint includes serverId.
  const cooldownMs = Math.max(0, Number(input.cooldownMinutes ?? 0)) * 60_000;
  if (
    existing &&
    existing.status === "RESOLVED" &&
    cooldownMs > 0 &&
    existing.lastNotifiedAt &&
    now.getTime() - existing.lastNotifiedAt.getTime() < cooldownMs
  ) {
    return {
      incidentId: existing.id,
      created: false,
      fired: false,
      notified: false,
      level: existing.level,
    };
  }

  // An alert that keeps coming back pushes nothing more outside the site (see ./repeat-openings).
  const recentOpenings = rememberOpening(existing?.recentOpenings ?? [], now);
  const pushes = openingPushes(recentOpenings.length, await repeatPushLimit());
  const channels = channelsOfOpening(input.notifyChannels, pushes.held);
  // A rule without a channel outside the site has nothing to hold back.
  const pushesHeld = channels.length < input.notifyChannels.length;
  const reopenData = {
    status: "OPEN" as const,
    createdAt: now,
    level: 1,
    value: input.value,
    operator: input.operator,
    threshold: input.threshold,
    title: input.title,
    message: input.message,
    serverName: input.serverName,
    acknowledgedAt: null,
    acknowledgedById: null,
    escalatedAt: null,
    escalationMinutes: null,
    resolvedAt: null,
    lastNotifiedAt: now,
    recentOpenings,
    pushesHeld,
    ...initialDeliveryState(now, channels),
  };
  const reopen = (previous: AlertIncident) => saveOpening(input, now, async (tx) => {
    const [row] = await tx.alertIncident.updateManyAndReturn({
      where: { id: previous.id, status: previous.status, lastNotifiedAt: previous.lastNotifiedAt, resolvedAt: previous.resolvedAt },
      data: reopenData,
    });
    return row ?? null;
  });
  let incident;
  let created = false;
  if (existing) {
    const reopened = await reopen(existing);
    if (!reopened) return alreadyReopened(existing.id);
    incident = reopened;
  } else {
    try {
      incident = await saveOpening(input, now, (tx) => tx.alertIncident.create({
        data: {
          fingerprint, createdAt: now,
          ruleId: input.ruleId,
          serverId: input.serverId,
          serverName: input.serverName,
          metric: input.metric,
          operator: input.operator,
          threshold: input.threshold,
          value: input.value,
          status: "OPEN",
          level: 1,
          title: input.title,
          message: input.message,
          lastNotifiedAt: now,
          recentOpenings,
          pushesHeld,
          ...initialDeliveryState(now, channels),
        },
      }));
      created = true;
    } catch (error) {
      // Concurrent create on unique fingerprint — re-load and treat as refresh.
      if (!isUniqueViolation(error)) throw error;
      const raced = await prisma.alertIncident.findUnique({ where: { fingerprint } });
      if (!raced) throw error;
      if (raced.status === "OPEN" || raced.status === "ACKNOWLEDGED") {
        await refreshIncident(raced, input);
        return {
          incidentId: raced.id,
          created: false,
          fired: false,
          notified: false,
          level: raced.level,
        };
      }
      // Reread cooldown and choose a stamp newer than the opening that raced us.
      return openOrRefreshAlertIncident(input);
    }
  }

  // Silence started while the evaluation waited. A still-matching host can
  // claim its opening and remediation together when the window ends.
  if (!incident) return { incidentId: null, created: false, fired: false, notified: false, level: 1 };
  const incidentId = incident.id;
  const dispatch = await dispatchFiredNotice({
    ...input, incidentId, round: { id: incidentId, status: "OPEN", level: 1, lastNotifiedAt: now, notifyAttempts: 1 },
    lastPush: pushes.last ? recentOpenings.length : undefined,
  }, channels);
  // Delivery state is kept apart from the incident state so a failed channel
  // is retried by later evaluations instead of being forgotten. Best effort:
  // losing this bookkeeping must not turn a recorded fire into a failure — the
  // intent persisted with the incident then still has every channel pending.
  try {
    // This opening only (stamped with `now` above). Resolved and opened again
    // while this send ran, the incident has the same id, OPEN and level 1:
    // the late result cleared the new round's failed channels and retry.
    const maxAttempts = await notifyMaxAttempts();
    await withSamplingClaim(input.evaluation?.claim, (tx) => tx.alertIncident.updateMany({
      where: { id: incidentId, status: "OPEN", level: 1, lastNotifiedAt: now, notifyAttempts: 1 },
      data: deliveryState(now, 1, dispatch, maxAttempts),
    }));
  } catch (error) {
    if (error instanceof LeaseLostError) throw error;
    logger.error("failed to record alert notification delivery state", {
      incidentId: incident.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // `notified` must reflect reality. Reporting true while every channel failed
  // is the worst kind of silent failure: the operator believes they were paged.
  if (dispatch.failed.length > 0) {
    logger.warn("alert incident notification partially or fully failed", {
      incidentId: incident.id,
      delivered: dispatch.delivered,
      failed: dispatch.failed,
    });
  }

  return {
    incidentId: incident.id,
    created,
    fired: true,
    notified: dispatch.delivered.length > 0,
    level: 1,
    deliveredChannels: dispatch.delivered,
    failedChannels: dispatch.failed,
  };
}

export async function resolveAlertIncident(input: AlertResolutionInput): Promise<{
  resolved: boolean;
  incidentId?: string;
  notified?: boolean;
  deliveredChannels?: string[];
  failedChannels?: { channel: string; error: string }[];
}> {
  const fingerprint = buildAlertFingerprint(input.ruleId, input.serverId, input.metric);
  const existing = await prisma.alertIncident.findUnique({ where: { fingerprint } });
  if (!existing || existing.status === "RESOLVED") {
    return { resolved: false };
  }

  const now = new Date();
  if (isNowInAlertSilenceWindow(input.silenceWindows ?? [], now)) return { resolved: false };
  // Only the caller that actually moves it to RESOLVED notifies: two
  // evaluations seeing the metric recover used to send "resolved" twice.
  const claimed = await incidentWrite(input, async (tx) => {
    const result = await tx.alertIncident.updateMany({
      where: { id: existing.id, createdAt: existing.createdAt, status: { in: ["OPEN", "ACKNOWLEDGED"] }, lastNotifiedAt: existing.lastNotifiedAt },
      // The recovery is owed to every channel until it has it (see ./recovery-delivery).
      data: { status: "RESOLVED", resolvedAt: now, ...initialDeliveryState(now, channelsOfOpening(input.notifyChannels, existing.pushesHeld)) },
    });
    if (result.count) await recordSample(tx, input, existing.id);
    return result.count;
  });
  if (!claimed) return { resolved: false };

  if (input.evaluation) {
    await auditSystemAction("alert_incident.resolve", {
      incidentId: existing.id, openedAt: existing.createdAt.toISOString(), manual: false,
    }, "INFO", input.teamId);
  }
  const dispatch = await dispatchResolvedNotice(input, existing, now);
  await prisma.alertIncident.updateMany({
    where: { id: existing.id, status: "RESOLVED", resolvedAt: now, notifyAttempts: 1 },
    data: deliveryState(now, 1, dispatch, await notifyMaxAttempts()),
  });
  if (dispatch.failed.length > 0) {
    logger.warn("alert resolution notification partially or fully failed", {
      incidentId: existing.id,
      delivered: dispatch.delivered,
      failed: dispatch.failed,
    });
  }

  // The DB state change is what "resolved" means; delivery is reported separately
  // so a dead notify channel cannot make a resolved incident look unresolved.
  return {
    resolved: true,
    incidentId: existing.id,
    notified: dispatch.delivered.length > 0,
    deliveredChannels: dispatch.delivered,
    failedChannels: dispatch.failed,
  };
}
