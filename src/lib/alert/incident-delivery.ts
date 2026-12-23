import type { AlertIncident } from "@prisma/client";
import { prisma } from "@/lib/db";
import { isNowInAlertSilenceWindow } from "./silence-window";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { withSamplingClaim } from "@/lib/monitoring/sampling-claim";
import type { NotificationMessage } from "@/lib/notification/message";
import { incidentUrl, settleNotices } from "@/lib/notification/settled";
import { getRuntimeSettingNumber } from "@/lib/settings/runtime";
import { readDeliveryIntent, type AlertEvaluation, type DeliveryRound, type DeliveryTarget } from "./delivery-intent";
import { alertRecipients, dispatchChannels, type AlertDispatchResult } from "./incident-channels";
import { alertMetricUnit } from "./metric-unit";
import { alertOperatorSign } from "./operator";
import { channelsOfOpening, openingPushes, repeatPushLimit } from "./repeat-openings";

const logger = createLogger("alert:incidents");

export type AlertFireInput = {
  evaluation?: AlertEvaluation;
  playbookIds?: string[];
  silenceWindows?: string[];
  ruleId: string;
  ruleName: string;
  serverId: string | null;
  serverName: string;
  metric: string;
  operator: string;
  threshold: number;
  value: number;
  notifyChannels: string[];
  webhookUrl?: string | null;
  onCallUserIds?: string[];
  title: string;
  message: string;
  /** The watched services that are down: names, which the in-app notice shows in every language. */
  services?: string[];
  /** Who asked to be told (they marked one of these services), beside the rule's audience. */
  askedBy?: string[];
  /** Something new under an alert that is open already (a further service stopped): it opens again and is told again. */
  again?: boolean;
  /** Multi-tenant stamp for in-app notifications (from AlertRule.teamId). */
  teamId?: string | null;
  /**
   * Optional per-rule cooldown (minutes). When a prior incident for this
   * fingerprint was notified and is RESOLVED, suppress re-open+notify until
   * lastNotifiedAt + cooldown elapses. OPEN/ACKNOWLEDGED still never re-notify.
   */
  cooldownMinutes?: number;
};

export type AlertResolutionInput = {
  evaluation?: AlertEvaluation;
  ruleId: string;
  /** Rule name for the localized in-app notification. */
  ruleName?: string;
  serverId: string | null;
  metric: string;
  title: string;
  message: string;
  notifyChannels: string[];
  silenceWindows?: string[];
  webhookUrl?: string | null;
  onCallUserIds?: string[];
  teamId?: string | null;
};

/** The first five names, then how many more. */
function namesOf(services: string[]): string {
  const more = services.length - 5;
  return services.slice(0, 5).join(", ") + (more > 0 ? ` +${more}` : "");
}

/** In-app copy for an incident event, rendered in each viewer's language. */
export function incidentNotice(
  event: "fired" | "resolved" | "escalated",
  incident: { serverName: string; ruleName: string; metric: string; operator?: string; threshold?: number; value?: number; services?: string[] },
  escalation?: { level: number; minutes: number },
): NotificationMessage {
  const offline = incident.metric === "server_offline";
  const base = { server: incident.serverName, rule: incident.ruleName };
  const metricKey = `alertRulesPage.createForm.metric.${incident.metric}`;
  if (event === "escalated") return { code: "alertEscalated", params: { ...base, metricKey, ...escalation } };
  if (event === "resolved") {
    if (offline) return { code: "alertBackOnline", params: base };
    return incident.metric === "service_down" ? { code: "alertServicesBack", params: base } : { code: "alertResolved", params: { ...base, metricKey } };
  }
  if (offline) return { code: "alertOffline", params: base };
  if (incident.services?.length) return { code: "alertServicesDown", params: { ...base, services: namesOf(incident.services) } };
  const value = incident.value ?? 0;
  // Every reader sees this in their own language: a percent sign needs none, and the other names carry their unit.
  const unit = alertMetricUnit(incident.metric) === "percent" ? "%" : "";
  return {
    code: "alertFired",
    params: {
      ...base,
      metricKey,
      // The sign, as the rules page writes the condition: the rule form's words ("Greater than or equal") stood in the
      // middle of a sentence. A sign needs no language.
      operator: alertOperatorSign(incident.operator ?? ""),
      threshold: `${incident.threshold ?? 0}${unit}`,
      value: `${Number.isInteger(value) ? value : value.toFixed(1)}${unit}`,
    },
  };
}

/** Fallback when the `alerts.notifyMaxAttempts` setting cannot be read. */
const MAX_NOTIFY_ATTEMPTS = 8;

export async function notifyMaxAttempts(): Promise<number> {
  return getRuntimeSettingNumber("alerts.notifyMaxAttempts").catch(() => MAX_NOTIFY_ATTEMPTS);
}

/** 1, 2, 4 … minutes after attempt n, capped at an hour. */
export function nextNotifyRetryAt(now: Date, attempts: number): Date {
  return new Date(now.getTime() + Math.min(60, 2 ** Math.max(0, attempts - 1)) * 60_000);
}

function summarizeFailures(failed: { channel: string; error: string }[]): string {
  return failed.map((item) => `${item.channel}: ${item.error}`).join("; ").slice(0, 1000);
}

/** Delivery bookkeeping after an attempt; nothing pending → no retry scheduled. */
export function deliveryState(now: Date, attempts: number, { failed, deferred = [] }: AlertDispatchResult, maxAttempts = MAX_NOTIFY_ATTEMPTS) {
  const pending = Array.from(new Set([...failed.map((item) => item.channel), ...deferred]));
  if (deferred.length) attempts = Math.max(0, attempts - 1);
  return {
    pendingNotifyChannels: pending,
    notifyAttempts: attempts,
    nextNotifyAt: pending.length > 0 && attempts < maxAttempts ? nextNotifyRetryAt(now, attempts) : null,
    lastNotifyError: failed.length > 0 ? summarizeFailures(failed) : null,
  };
}

/**
 * Delivery intent persisted together with the incident's (re)opening, before
 * anything is sent: every configured channel is pending and attempt 1 is
 * claimed until its retry time. If the process dies before or during the
 * send, or the bookkeeping after it fails, a later evaluation finds the
 * channels still pending once that time has passed and sends again. This is
 * at-least-once: a channel that did deliver before the crash may receive the
 * fired notice twice, which is preferable to never paging anyone. It also
 * replaces whatever delivery state a previous round of a reopened incident
 * left behind.
 */
export function initialDeliveryState(now: Date, notifyChannels: string[]) {
  const pending = Array.from(new Set(notifyChannels));
  return {
    pendingNotifyChannels: pending,
    notifyAttempts: 1,
    nextNotifyAt: pending.length > 0 ? nextNotifyRetryAt(now, 1) : null,
    lastNotifyError: null,
  };
}

/** The last opening that pushes (the n-th of n allowed within 24 hours) says so to the channels it is the last for. */
type FireDispatchInput = AlertFireInput & { incidentId: string; round: DeliveryRound; lastPush?: number };

export function dispatchFiredNotice(input: FireDispatchInput, notifyChannels: string[]) {
  return alertRecipients({ ...input, also: input.askedBy }).then((recipients) => dispatchChannels({
    target: input, round: input.round, recipients,
    type: "server_alert",
    notice: incidentNotice("fired", input),
    title: input.title,
    message: input.message,
    pushMessage: input.lastPush ? t("backend.alert.repeatLimit", { message: input.message, count: input.lastPush }) : undefined,
    actionUrl: incidentUrl(input.incidentId),
    notifyChannels,
    webhookUrl: input.webhookUrl,
    contextLines: [
      `Server: ${input.serverName}`,
      `Metric: ${input.metric}`,
      `Current: ${input.value}`,
      `Threshold: ${input.operator} ${input.threshold}`,
      `Level: 1`,
      `Incident: ${input.incidentId}`,
    ],
    level: 1,
    teamId: input.teamId ?? null,
  }));
}

type EscalationDispatchInput = {
  round: DeliveryRound;
  target: DeliveryTarget;
  incident: { id: string; title: string; message: string; serverName: string; metric: string; createdAt: Date };
  rule: { name: string; teamId: string | null; onCallUserIds: string[]; webhookUrl: string | null };
  level: number;
  minutes: number;
};

/** Who was told of an alert about a watched service hears how it goes on: the marks may have changed since. */
async function toldOf({ id, metric }: { id: string; metric: string }): Promise<string[]> {
  if (metric !== "service_down") return [];
  const link = incidentUrl(id);
  const rows = await prisma.notification.findMany({ where: { type: "server_alert", actionUrl: link }, distinct: ["userId"], select: { userId: true }, take: 50 });
  return rows.map(({ userId }) => userId);
}

/** Escalation copy to on-call plus the notification managers of the same scope. */
export async function dispatchEscalationNotice({ incident, rule, level, minutes, target, round }: EscalationDispatchInput, notifyChannels: string[]) {
  const { teamId } = rule, { serverId } = target;
  const onCall = await alertRecipients({ onCallUserIds: rule.onCallUserIds, teamId, serverId, also: await toldOf(incident) });
  // On L2+, also include notification:manage users in the same team scope.
  const managers = await alertRecipients({ teamId, serverId });
  const dispatch = await dispatchChannels({
    target, round, recipients: [...new Map([...onCall, ...managers].map((recipient) => [recipient.userId, recipient])).values()],
    type: "server_alert",
    notice: incidentNotice("escalated", { ...incident, ruleName: rule.name }, { level, minutes }),
    title: incident.title,
    message: t("backend.alert.escalated", { message: incident.message, minutes, level }),
    actionUrl: incidentUrl(incident.id),
    notifyChannels,
    webhookUrl: rule.webhookUrl,
    contextLines: [
      `Server: ${incident.serverName}`,
      `Metric: ${incident.metric}`,
      `Level: ${level}`,
      // Every opening and reopening stamps createdAt: the opening of this round.
      `Open since: ${incident.createdAt.toISOString()}`,
      `Incident: ${incident.id}`,
    ],
    level,
    teamId: rule.teamId,
  });
  await settleNotices({ incidentId: incident.id });
  return dispatch;
}

/** How long an incident was open, in the platform's language: "6 分钟", "2 小时 5 分钟", "3 天 4 小时". */
function openFor(openedAt: Date | null | undefined, resolvedAt: Date): string | null {
  if (!openedAt) return null;
  const minutes = Math.round((resolvedAt.getTime() - openedAt.getTime()) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 0) return null;
  if (minutes < 60) return t("backend.alert.duration.minutes", { minutes: Math.max(1, minutes) });
  if (minutes < 1440) return t("backend.alert.duration.hours", { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
  return t("backend.alert.duration.days", { days: Math.floor(minutes / 1440), hours: Math.floor((minutes % 1440) / 60) });
}

/** `resolvedAt` names the round: this recovery and no later one. */
export async function dispatchResolvedNotice(input: AlertResolutionInput, existing: AlertIncident, resolvedAt: Date, attempt = 1) {
  await settleNotices({ incidentId: existing.id });
  const recipients = await alertRecipients({ ...input, also: await toldOf(existing) });
  // Every opening stamps createdAt: the recovery says how long this round lasted.
  const lasted = openFor(existing.createdAt, resolvedAt);
  return dispatchChannels({
    target: input, round: { id: existing.id, status: "RESOLVED", resolvedAt, level: existing.level, lastNotifiedAt: existing.lastNotifiedAt, notifyAttempts: attempt }, recipients,
    type: "alert_resolved",
    notice: input.ruleName ? incidentNotice("resolved", { ...existing, ruleName: input.ruleName }) : undefined,
    title: input.title,
    message: lasted ? t("backend.alert.lasted", { message: input.message, duration: lasted }) : input.message,
    actionUrl: incidentUrl(existing.id),
    // An opening that pushed nothing outside the site does not push its recovery either.
    notifyChannels: channelsOfOpening(input.notifyChannels, existing.pushesHeld),
    webhookUrl: input.webhookUrl,
    contextLines: [
      `Server: ${existing.serverName}`,
      `Metric: ${existing.metric}`,
      `Incident: ${existing.id}`,
      `Previous level: ${existing.level}`,
    ],
    level: existing.level,
    teamId: input.teamId ?? null,
  });
}

/** The count a retried fired notice still names when its opening was the last that pushes. */
async function lastPushOf(openings: Date[] | undefined) {
  const count = openings?.length ?? 0;
  return openingPushes(count, await repeatPushLimit()).last ? count : undefined;
}

/**
 * Re-send the pending notification to the channels that have not received it:
 * the fired notice at level 1, the latest escalation notice above it (an
 * escalation replaces the pending state of the round before it, see
 * {@link escalateOverdueAlertIncidents}). Only for OPEN incidents: an
 * acknowledged one has been seen by a person. The attempt is claimed with a
 * CAS on nextNotifyAt first, so two evaluators that see the same due row
 * cannot both send.
 */
export async function retryPendingIncidentDelivery(
  existing: {
    id: string;
    status: string;
    level: number;
    title: string;
    message: string;
    serverName: string;
    metric: string;
    createdAt: Date;
    pendingNotifyChannels?: string[] | null;
    notifyAttempts?: number | null;
    nextNotifyAt?: Date | null;
    /** Snapshot taken when the incident escalated; used for retry copy. */
    escalationMinutes?: number | null;
    /** Stamped by each opening and escalation: which round this is. */
    lastNotifiedAt?: Date | null;
    /** The openings within 24 hours of this one, this one last. */
    recentOpenings?: Date[];
  },
  input: AlertFireInput,
  now: Date,
): Promise<AlertDispatchResult & { attempted: boolean }> {
  const round = { id: existing.id, status: "OPEN" as const, level: existing.level, lastNotifiedAt: existing.lastNotifiedAt ?? null };
  const attempts = existing.notifyAttempts ?? 0;
  if (existing.status !== "OPEN" || !existing.pendingNotifyChannels?.length) return { delivered: [], failed: [], attempted: false };
  const pending = existing.pendingNotifyChannels.filter((channel) => input.notifyChannels.includes(channel));
  const intent = input.evaluation && await readDeliveryIntent(input.ruleId, existing.id, prisma);
  if (!pending.length || (input.evaluation && input.evaluation.version !== intent?.version)) {
    await withSamplingClaim(input.evaluation?.claim, (tx) => tx.alertIncident.updateMany({
      where: { ...round, notifyAttempts: attempts, pendingNotifyChannels: { equals: existing.pendingNotifyChannels ?? [] } },
      data: { pendingNotifyChannels: [], nextNotifyAt: null, lastNotifyError: null },
    }));
    return { delivered: [], failed: [], attempted: false };
  }
  const maxAttempts = await notifyMaxAttempts();
  if (!existing.nextNotifyAt || existing.nextNotifyAt.getTime() > now.getTime() || attempts >= maxAttempts
    || isNowInAlertSilenceWindow(input.silenceWindows ?? [])) return { delivered: [], failed: [], attempted: false };
  // A re-sent escalation quotes the window that triggered it, which every escalation records.
  const escalationMinutes = existing.level > 1 ? existing.escalationMinutes : 0;
  if (escalationMinutes == null) throw new Error(`Alert incident ${existing.id} is escalated but records no escalation window`);
  const claimed = await withSamplingClaim(input.evaluation?.claim, (tx) => tx.alertIncident.updateMany({
    where: { ...round, notifyAttempts: attempts, nextNotifyAt: existing.nextNotifyAt },
    data: { notifyAttempts: attempts + 1, nextNotifyAt: nextNotifyRetryAt(now, attempts + 1) },
  }));
  if (claimed.count === 0) return { delivered: [], failed: [], attempted: false };
  const claimedRound = { ...round, notifyAttempts: attempts + 1 };
  const dispatch = existing.level > 1
    ? await dispatchEscalationNotice({
        target: input, round: claimedRound, incident: existing,
        rule: {
          name: input.ruleName,
          teamId: input.teamId ?? null,
          onCallUserIds: input.onCallUserIds ?? [],
          webhookUrl: input.webhookUrl ?? null,
        },
        level: existing.level,
        minutes: escalationMinutes,
      }, pending)
    : await dispatchFiredNotice({ ...input, incidentId: existing.id, round: claimedRound, lastPush: await lastPushOf(existing.recentOpenings) }, pending);
  // Only for the round it sent: an escalation in the meantime replaced the
  // pending state, and this late level-N result must not clear it — nor the
  // state of a later opening of the same incident (same id, OPEN, level 1).
  await withSamplingClaim(input.evaluation?.claim, (tx) => tx.alertIncident.updateMany({
    where: { ...round, notifyAttempts: attempts + 1 },
    data: deliveryState(now, attempts + 1, dispatch, maxAttempts),
  }));
  if (dispatch.failed.length > 0) {
    logger.warn("alert incident notification retry failed", { incidentId: existing.id, attempt: attempts + 1, failed: dispatch.failed });
  }
  return { ...dispatch, attempted: true };
}
