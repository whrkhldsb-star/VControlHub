/**
 * `service_down` rules against the marks of "tell me when it stops": the value is how many marked services of a
 * server are down (two reads in a row found them not running, and they do not rest). The marks are read as they were
 * stored by the scheduled check and the services page, never by contacting a server here. A server whose marks are
 * unknown (a state older than three check intervals, or one never seen) says nothing: no new alert and no recovery;
 * the offline and "not manageable" rules speak for a server that cannot be read. A server without marks has none down,
 * so an alert left from marks since removed resolves. One alert per server names all that are down; a further one that
 * stops while it is open opens it again and is told, to whoever marked it and to the rule's audience: "tell me when it
 * stops" is about each service. Cooldown, silence windows, escalation, the repeat limit, the
 * remediation and "leave this server out" are the incident lifecycle's, as for every rule.
 */
import { liveCustomerRowsWhere, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { buildAlertFingerprint, openOrRefreshAlertIncident, resolveAlertIncident } from "@/lib/alert/incidents";
import { indexRuleTargets } from "@/lib/alert/rule-targets";
import { isNowInAlertSilenceWindow } from "@/lib/alert/silence-window";
import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import type { SamplingClaim } from "@/lib/monitoring/sampling-claim";
import { canAlertRuleTargetTeam } from "@/lib/monitoring";
import { downServicesSentence, watchedServiceStatus } from "@/lib/server-services";
import { matchStartedAtForServer, parseAlertMatchState, persistMatchState } from "./alert-match-state";
import { alertThresholdCrossed } from "@/lib/alert/operator";
import type { EvaluatedAlertRule } from "./alert-rule-evaluation";

export const SERVICE_WATCH_METRIC = "service_down";

export function isServiceWatchMetric(metric: string): boolean {
  return metric === SERVICE_WATCH_METRIC;
}

export async function evaluateServiceWatchAlerts(rules: EvaluatedAlertRule[], options: { session?: TeamSession; claim?: SamplingClaim; now?: Date } = {}) {
  const now = options.now ?? new Date();
  const open = await prisma.alertIncident.findMany({
    where: { status: { in: ["OPEN", "ACKNOWLEDGED"] }, metric: SERVICE_WATCH_METRIC, serverId: { not: null }, ruleId: { in: rules.map((rule) => rule.id) } },
    select: { fingerprint: true, serverId: true },
  });
  const openFingerprints = new Set(open.map((incident) => incident.fingerprint));
  const marked = await prisma.serverServiceWatch.findMany({ distinct: ["serverId"], select: { serverId: true } });
  const candidates = [...new Set([...marked.map(({ serverId }) => serverId), ...open.map(({ serverId }) => serverId!)])];
  if (!candidates.length) return;
  options.claim?.signal.throwIfAborted();
  const servers = await prisma.server.findMany({
    where: { id: { in: candidates }, enabled: true, ...liveCustomerRowsWhere(), ...(options.session ? { AND: [serverTeamWhere(options.session)] } : {}) },
    select: { id: true, name: true, teamId: true },
  });
  const status = await watchedServiceStatus(servers.map(({ id }) => id), now);
  const selectTargets = indexRuleTargets(servers, server => server.id);
  for (const rule of rules) {
    options.claim?.signal.throwIfAborted();
    if (isNowInAlertSilenceWindow(rule.silenceWindows)) continue;
    const matchState = parseAlertMatchState(rule.matchState);
    let dirty = false;
    let firedAt: Date | null = null;
    for (const server of selectTargets(rule)) {
      if (!canAlertRuleTargetTeam(rule.teamId, server.teamId)) continue;
      const seen = status.get(server.id);
      if (!seen?.known) continue;
      const fingerprint = buildAlertFingerprint(rule.id, server.id, rule.metric);
      const evaluation = { version: rule.version, sampledAt: seen.seenAt ?? now, claim: options.claim };
      const value = seen.down.length;
      const crossed = alertThresholdCrossed(rule.operator, value, rule.threshold);
      // Which services the open alert has named, beside the start of the match: `<server>/<service>` in the rule's state.
      const named = (service: string) => `${server.id}/${service}`;
      const down = new Set(crossed ? [server.id, ...seen.down.map(({ name }) => named(name))] : []);
      for (const key of Object.keys(matchState)) {
        if ((key === server.id || key.startsWith(`${server.id}/`)) && !down.has(key)) { delete matchState[key]; dirty = true; }
      }
      if (!crossed) {
        if (!openFingerprints.has(fingerprint)) continue;
        await resolveAlertIncident({
          ruleId: rule.id, evaluation, silenceWindows: rule.silenceWindows, ruleName: rule.name, serverId: server.id, metric: rule.metric,
          title: t("backend.alert.resolvedTitle.serviceDown", { server: server.name }),
          message: t("backend.alert.resolvedMessage.serviceDown", { rule: rule.name }),
          notifyChannels: rule.notifyChannels, webhookUrl: rule.webhookUrl, onCallUserIds: rule.onCallUserIds ?? [], teamId: rule.teamId ?? null,
        });
        continue;
      }
      // The two reads are the duration; a rule edited to wait longer waits as every rule does.
      if (rule.durationSeconds > 0 && !openFingerprints.has(fingerprint)) {
        const started = matchStartedAtForServer(matchState, server.id);
        if (!started) { matchState[server.id] = now.toISOString(); dirty = true; continue; }
        if (now.getTime() - started.getTime() < rule.durationSeconds * 1000) continue;
      }
      const fire = await openOrRefreshAlertIncident({
        ruleId: rule.id, evaluation, playbookIds: rule.playbookIds, silenceWindows: rule.silenceWindows, ruleName: rule.name,
        serverId: server.id, serverName: server.name, metric: rule.metric, operator: rule.operator, threshold: rule.threshold, value,
        notifyChannels: rule.notifyChannels, webhookUrl: rule.webhookUrl, onCallUserIds: rule.onCallUserIds ?? [],
        title: t("backend.alert.title.serviceDown", { server: server.name }),
        message: t("backend.alert.message.serviceDown", { rule: rule.name, services: downServicesSentence(seen.down, t) }),
        services: seen.down.map(({ name }) => name), askedBy: seen.down.flatMap(({ markedById }) => markedById ?? []),
        again: seen.down.some(({ name }) => !matchState[named(name)]), teamId: rule.teamId ?? null, cooldownMinutes: rule.cooldownMinutes,
      });
      if (fire.fired) {
        firedAt = now;
        for (const { name } of seen.down) matchState[named(name)] = now.toISOString();
      }
      if (!matchState[server.id]) { matchState[server.id] = now.toISOString(); dirty = true; }
    }
    if (dirty || firedAt) await persistMatchState(rule, matchState, firedAt ? { lastTriggeredAt: firedAt } : {}, options.claim);
  }
}
