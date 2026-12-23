/**
 * One alert rule against the servers it watches: per-server threshold checks,
 * duration windows, incident opening and recovery, and the rule's per-server
 * match state (see `./alert-match-state`). `evaluateAlerts` (./service-alerts)
 * loads the rules and the fleet snapshot and runs this for each rule.
 */
import type { Prisma } from "@prisma/client";
import type { TeamSession } from "@/lib/auth/team-scope";
import type { verifiedRuleChannels } from "@/lib/alert/channel-grants";
import { buildAlertFingerprint, openOrRefreshAlertIncident, resolveAlertIncident } from "@/lib/alert/incidents";
import { alertValueText } from "@/lib/alert/metric-unit";
import { alertOperatorSign } from "@/lib/alert/operator";
import { ruleWatches } from "@/lib/alert/rule-targets";
import { isNowInAlertSilenceWindow } from "@/lib/alert/silence-window";
import { t } from "@/lib/i18n/service-translations";
import { isUnmanageable, sampledEndpoint } from "@/lib/monitoring";
import { sampleErrorReason } from "@/lib/monitoring/sample-error-reason";
import type { SamplingClaim } from "@/lib/monitoring/sampling-claim";
import { matchStartedAtForServer, parseAlertMatchState, persistMatchState, type AlertMatchState } from "./alert-match-state";
import type { collectAllHealth } from "./service-collect";

export const ALERT_RULE_SELECT = {
  id: true,
  name: true,
  metric: true,
  threshold: true,
  operator: true,
  durationSeconds: true,
  enabled: true,
  matchState: true,
  lastTriggeredAt: true,
  cooldownMinutes: true,
  silenceWindows: true,
  serverIds: true,
  excludedServerIds: true,
  notifyChannels: true,
  playbookIds: true,
  webhookUrl: true,
  escalationMinutes: true,
  onCallUserIds: true,
  teamId: true,
  updatedAt: true,
} as const;

/** A rule as evaluated: its configuration digest and the channels it may still deliver to. */
export type EvaluatedAlertRule = Prisma.AlertRuleGetPayload<{ select: typeof ALERT_RULE_SELECT }> & {
  version: string;
  notifyChannels: Awaited<ReturnType<typeof verifiedRuleChannels>>;
};

type HealthServer = Awaited<ReturnType<typeof collectAllHealth>>["servers"][number];

export type AlertRuleContext = {
  /** The fleet snapshot of this pass, every server the rules may target. */
  servers: HealthServer[];
  /** Incidents still open for the evaluated rules. */
  openFingerprints: ReadonlySet<string>;
  serverIdsForTeam: (teamId: string) => Promise<Set<string>>;
  session?: TeamSession;
  claim?: SamplingClaim;
};

type RulePass = {
  rule: EvaluatedAlertRule;
  /** Working copy of the rule's per-server match state for this pass. */
  matchState: AlertMatchState;
  dirty: boolean;
  fired: boolean;
  latestFireAt: Date | null;
  openFingerprints: ReadonlySet<string>;
  claim?: SamplingClaim;
};

type AlertEvaluation = Parameters<typeof resolveAlertIncident>[0]["evaluation"];

/** Render metric names in the notification language. */
function alertMetricLabel(metric: string): string {
  const key = `backend.metric.${metric}`;
  const label = t(key);
  return label === key ? metric.replace("_", " ") : label;
}

/** The sampled value a rule's metric reads from one server; undefined when the server reports none. */
export function alertMetricValue(metric: string, server: HealthServer): number | undefined {
  switch (metric) {
    case "cpu_usage":
      return server.cpu;
    case "mem_usage":
      return server.mem;
    case "disk_usage":
      return server.diskMax;
    case "server_offline":
      // A disabled host is intentionally unmonitored — collectAllHealth
      // reports it as status "offline" for the dashboard chip, but that is
      // an administrative state, not a network outage. Treating it as a
      // match here would fire a false "offline" alert on disable and a
      // false "back online" resolution on re-enable. Every other metric is
      // already immune (disabled hosts carry undefined cpu/mem → skipped);
      // this is the only metric that derives its value from `status`.
      // A host that answers while SSH or the Agent does not is out of reach all the same: nothing can be done there.
      return server.enabled
        ? server.status === "offline" || isUnmanageable(server)
          ? 1
          : 0
        : undefined;
    case "network_in":
      return server.networkInKbps;
    case "network_out":
      return server.networkOutKbps;
    case "load_avg":
      return server.loadAvg1m;
    case "swap_usage":
      return server.swapUsagePercent;
  }
  return undefined;
}

export function alertThresholdCrossed(operator: string, value: number, threshold: number): boolean {
  switch (operator) {
    case "gt":
      return value > threshold;
    case "gte":
      return value >= threshold;
    case "lt":
      return value < threshold;
    case "lte":
      return value <= threshold;
    case "eq":
      return value === threshold;
  }
  return false;
}

/** A server back within the threshold: resolve its incident and drop its match stamp. */
async function recoverServer(pass: RulePass, server: HealthServer, evaluation: AlertEvaluation) {
  const { rule, matchState } = pass;
  // Only this server's key counts as a prior match: a host that never entered
  // the duration window has nothing to resolve or clear.
  const hadMatch =
    Boolean(matchState[server.serverId]) ||
    pass.openFingerprints.has(buildAlertFingerprint(rule.id, server.serverId, rule.metric));
  if (!hadMatch) return;
  const resolvedTitle = rule.metric === "server_offline"
    ? t("backend.alert.resolvedTitle.offline", { server: server.serverName })
    : t("backend.alert.resolvedTitle.metric", { server: server.serverName, metric: alertMetricLabel(rule.metric) });
  const resolvedMessage =
    rule.metric === "server_offline"
      ? t("backend.alert.resolvedMessage.offline", { rule: rule.name, server: server.serverName })
      : t("backend.alert.resolvedMessage.metric", { rule: rule.name, metric: alertMetricLabel(rule.metric), operator: alertOperatorSign(rule.operator), threshold: alertValueText(rule.metric, rule.threshold, t) });
  await resolveAlertIncident({
    ruleId: rule.id, evaluation,
    silenceWindows: rule.silenceWindows,
    ruleName: rule.name,
    serverId: server.serverId,
    metric: rule.metric,
    title: resolvedTitle,
    message: resolvedMessage,
    notifyChannels: rule.notifyChannels,
    webhookUrl: rule.webhookUrl,
    onCallUserIds: rule.onCallUserIds ?? [],
    teamId: rule.teamId ?? null,
  });
  if (matchState[server.serverId]) {
    delete matchState[server.serverId];
    pass.dirty = true;
  }
}

/** A server past the threshold: wait out the rule's duration, then open or refresh its incident. */
async function fireServer(pass: RulePass, server: HealthServer, evaluation: AlertEvaluation, value: number) {
  const { rule, matchState } = pass;
  const now = new Date();
  // One failed login is not yet a server out of reach: an unmanageable one waits for a second sample in a row.
  const unmanageable = rule.metric === "server_offline" && isUnmanageable(server);
  if ((rule.durationSeconds > 0 || unmanageable) && !pass.openFingerprints.has(buildAlertFingerprint(rule.id, server.serverId, rule.metric))) {
    const started = matchStartedAtForServer(matchState, server.serverId);
    if (!started) {
      matchState[server.serverId] = now.toISOString();
      pass.dirty = true;
      return;
    }
    const matchedForMs = now.getTime() - started.getTime();
    if (matchedForMs < rule.durationSeconds * 1000) return;
  }

  // Do not gate multi-host fires on rule.lastTriggeredAt — that stamp is
  // fleet-wide and would suppress host B after host A notified. Per-host
  // spam control lives in openOrRefreshAlertIncident (notified=false while
  // OPEN/ACKNOWLEDGED). Escalation of open incidents is handled separately.

  const title = unmanageable ? t("backend.alert.title.unmanageable", { server: server.serverName })
    : rule.metric === "server_offline"
      ? t("backend.alert.title.offline", { server: server.serverName })
      : t("backend.alert.title.metric", { server: server.serverName, metric: alertMetricLabel(rule.metric) });
  // What is wrong, in words: why the host does not answer, that it still answers, or the value beside the threshold.
  const message = unmanageable
    ? t("backend.alert.message.unmanageable", { rule: rule.name, rtt: server.latencyMs ?? "?", error: sampleErrorReason(server.errorDetail ?? server.error, t) })
    : rule.metric === "server_offline"
      ? t("backend.alert.message.offline", { rule: rule.name, reason: sampleErrorReason(server.errorDetail, t) })
      : t("backend.alert.message.metric", {
        rule: rule.name, metric: alertMetricLabel(rule.metric), operator: alertOperatorSign(rule.operator),
        threshold: alertValueText(rule.metric, rule.threshold, t), value: alertValueText(rule.metric, value, t),
      });

  const fire = await openOrRefreshAlertIncident({
    ruleId: rule.id, evaluation,
    playbookIds: rule.playbookIds,
    silenceWindows: rule.silenceWindows,
    ruleName: rule.name,
    serverId: server.serverId,
    serverName: server.serverName,
    metric: rule.metric,
    operator: rule.operator,
    threshold: rule.threshold,
    value,
    notifyChannels: rule.notifyChannels,
    webhookUrl: rule.webhookUrl,
    onCallUserIds: rule.onCallUserIds ?? [],
    title,
    message,
    teamId: rule.teamId ?? null,
    cooldownMinutes: rule.cooldownMinutes,
  });

  // The opening already queued any remediation. Stamp it even if delivery failed.
  if (fire.fired) {
    pass.fired = true;
    pass.latestFireAt = now;
  }

  // Keep the original crossing even when a notification is retried.
  if (!matchState[server.serverId]) {
    matchState[server.serverId] = now.toISOString();
    pass.dirty = true;
  }
}

async function evaluateServer(pass: RulePass, server: HealthServer) {
  const { rule } = pass;
  const evaluation = { version: rule.version, sampledAt: new Date(server.lastCheck), claim: pass.claim, [sampledEndpoint]: server[sampledEndpoint] };
  const value = alertMetricValue(rule.metric, server);
  if (value === undefined || !Number.isFinite(value)) return;
  if (alertThresholdCrossed(rule.operator, value, rule.threshold)) await fireServer(pass, server, evaluation, value);
  else await recoverServer(pass, server, evaluation);
}

/**
 * Prune match stamps for servers that have left this rule's scope —
 * deleted, disabled, removed from serverIds, left out, or moved to another team.
 * Their recovery branch never runs (they are no longer iterated), so
 * without this the matchState JSON accretes dead serverId keys forever,
 * and re-adding the same server later would inherit a stale match-start
 * and skip its duration window.
 */
function pruneOutOfScopeStamps(pass: RulePass, targetServers: HealthServer[]) {
  const targetIds = new Set(targetServers.map((s) => s.serverId));
  for (const key of Object.keys(pass.matchState)) {
    if (!targetIds.has(key)) {
      delete pass.matchState[key];
      pass.dirty = true;
    }
  }
}

/** Evaluate one rule against the servers it targets and persist what changed. */
export async function evaluateAlertRule(rule: EvaluatedAlertRule, context: AlertRuleContext) {
  // A server the rule names is looked at even while it is switched off; a rule for all of them skips those.
  let targetServers = context.servers.filter((s) => ruleWatches(rule, s.serverId) && (rule.serverIds.length > 0 || s.enabled));
  if (rule.teamId != null) {
    const allowed = await context.serverIdsForTeam(rule.teamId);
    targetServers = targetServers.filter((s) => allowed.has(s.serverId) && (s.sampledTeamId === undefined || s.sampledTeamId === rule.teamId));
  }

  const matchState = parseAlertMatchState(rule.matchState);
  const pass: RulePass = {
    rule, matchState, dirty: false, fired: false, latestFireAt: null, openFingerprints: context.openFingerprints, claim: context.claim,
  };

  for (const server of targetServers) {
    context.claim?.signal.throwIfAborted();
    if (isNowInAlertSilenceWindow(rule.silenceWindows)) break;
    await evaluateServer(pass, server);
  }

  // Guard on a non-empty fleet snapshot so a transient empty collectAllHealth()
  // does not wipe in-progress timers.
  if (context.servers.length > 0 && !context.session) pruneOutOfScopeStamps(pass, targetServers);

  if (pass.dirty || pass.fired) {
    await persistMatchState(
      rule,
      pass.matchState,
      pass.fired && pass.latestFireAt
        ? { lastTriggeredAt: pass.latestFireAt }
        : {}, context.claim,
    );
  }
}
