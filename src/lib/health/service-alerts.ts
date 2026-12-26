/**
 * Health service — alert evaluation + notification dispatch
 *
 * `evaluateAlerts` reads enabled alert rules, fetches the current
 * `HealthOverview` (via the collector in `./service-collect`), filters
 * by silence-window / cooldown / duration, opens AlertIncident records,
 * routes on-call users, and escalates unacknowledged incidents.
 *
 * Duration tracking is **per server** via `AlertRule.matchState`
 * (`{ [serverId]: ISO timestamp }`): one rule-wide stamp would skip the
 * duration or clear pending state across unrelated hosts.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { isAbortError } from "@/lib/errors/adapters";
import { liveCustomerRowsWhere, type TeamSession } from "@/lib/auth/team-scope";
import type { SamplingClaim } from "@/lib/monitoring/sampling-claim";
import { configurationDigest, verifiedRuleChannels } from "@/lib/alert/channel-grants";
import { escalateOverdueAlertIncidents } from "@/lib/alert/incidents";
import { retryPendingRecoveries } from "@/lib/alert/recovery-delivery";
import { ruleServerIdFilter } from "@/lib/alert/rule-targets";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { createLogger } from "@/lib/logging";

const alertEvalLogger = createLogger("health:alerts");

import { ALERT_RULE_SELECT, evaluateAlertRule, type EvaluatedAlertRule } from "./alert-rule-evaluation";
import { collectAllHealth } from "./service-collect";
import { isNowInAlertSilenceWindow } from "@/lib/alert/silence-window";
import {
  evaluateCapacityLinkedAlerts,
  isCapacityAlertMetric,
} from "./capacity-alert-link";
import { evaluateServiceWatchAlerts, isServiceWatchMetric } from "./service-watch-alerts";

export { parseAlertMatchState, matchStartedAtForServer, type AlertMatchState } from "./alert-match-state";

/** Every enabled rule in scope, with its configuration digest and the channels it may deliver to. */
async function loadEnabledAlertRules(ruleScope: Prisma.AlertRuleWhereInput, claim?: SamplingClaim): Promise<EvaluatedAlertRule[]> {
  const rules: EvaluatedAlertRule[] = [];
  let ruleCursorId: string | undefined;
  for (;;) {
    claim?.signal.throwIfAborted();
    const page = await prisma.alertRule.findMany({
      where: { enabled: true, ...ruleScope },
      select: ALERT_RULE_SELECT,
      orderBy: { id: "asc" },
      take: 200,
      ...(ruleCursorId ? { cursor: { id: ruleCursorId }, skip: 1 } : {}),
    });
    for (const rule of page) rules.push({ ...rule, version: configurationDigest(rule), notifyChannels: await verifiedRuleChannels(rule) });
    if (page.length < 200) break;
    ruleCursorId = page[page.length - 1]!.id;
  }
  return rules;
}

/** Server ownership lookups, cached for both explicit targets and whole-customer rules. */
function teamServerIds(claim?: SamplingClaim) {
  const cache = new Map<string, Set<string>>();
  return async function serverIdsForTeam(teamId: string): Promise<Set<string>> {
    const hit = cache.get(teamId);
    if (hit) return hit;
    const rows: Array<{ id: string }> = [];
    let serverCursor: { id: string } | undefined;
    do {
      claim?.signal.throwIfAborted();
      const page = await prisma.server.findMany({
        where: { teamId },
        select: { id: true },
        orderBy: { id: "asc" },
        take: 500,
        ...(serverCursor ? { cursor: serverCursor, skip: 1 } : {}),
      });
      rows.push(...page);
      serverCursor = page.length === 500 ? { id: page[page.length - 1]!.id } : undefined;
    } while (serverCursor);
    const set = new Set(rows.map((r) => r.id));
    cache.set(teamId, set);
    return set;
  };
}

/**
 * Evaluate alert rules against current fleet health.
 *
 * Called two ways:
 *  - background worker / AI ops with no argument → fleet-wide (every tenant).
 *  - a manual "evaluate now" trigger passes `ruleWhere` (a `activeCustomerTeamWhere(session)`
 *    fragment) so a team operator only evaluates their own rules and never
 *    opens/escalates/notifies — or runs playbooks against — other tenants' hosts.
 */
export async function evaluateAlerts(options?: { ruleWhere?: Record<string, unknown>; session?: TeamSession; claim?: SamplingClaim }) {
  // Fleet-wide passes cover platform rules and live customers' rules: a
  // deleted customer's rules would keep notifying its channels (and starting
  // its playbooks) and its open incidents kept escalating after removal.
  const ruleScope = options?.ruleWhere ? { AND: [liveCustomerRowsWhere(), options.ruleWhere] } : liveCustomerRowsWhere();
  const escalateOptions = { ruleTeamWhere: options?.ruleWhere, session: options?.session, claim: options?.claim };
  const rules = await loadEnabledAlertRules(ruleScope, options?.claim);
  const finish = async () => {
    await escalateOverdueAlertIncidents(escalateOptions);
    await retryPendingRecoveries(escalateOptions);
  };
  if (rules.length === 0) return finish();

  // Optional capacity-forecast rules (threshold = days until projected 85%).
  const capacityRules = rules.filter((r) => isCapacityAlertMetric(r.metric));
  // Watched services are read from the marks the services check stored, not from a fresh sample.
  const serviceRules = rules.filter((r) => isServiceWatchMetric(r.metric));
  const liveRules = rules.filter((r) => !isCapacityAlertMetric(r.metric) && !isServiceWatchMetric(r.metric));
  if (capacityRules.length > 0) {
    await evaluateCapacityLinkedAlerts(capacityRules, { session: options?.session, claim: options?.claim });
  }
  if (serviceRules.length > 0) {
    try {
      await evaluateServiceWatchAlerts(serviceRules, { session: options?.session, claim: options?.claim });
    } catch (error) {
      if (options?.claim?.signal.aborted || error instanceof LeaseLostError || isAbortError(error)) throw error;
      // The other rules still run: a broken read of the marks must not silence the offline alert.
      alertEvalLogger.error("watched service rule evaluation failed; continuing with the other rules", error);
    }
  }

  if (!liveRules.length) return finish();
  const targets = liveRules.map((rule) => {
    const id = ruleServerIdFilter(rule);
    return { ...(rule.teamId ? { teamId: rule.teamId } : {}), ...(id ? { id } : {}) };
  });
  const health = await collectAllHealth(options?.session, {
    includeMonthlyTraffic: false,
    claim: options?.claim, serverWhere: { enabled: true, ...(targets.some((scope) => !Object.keys(scope).length) ? {} : { OR: targets }) },
  });
  // Incidents still open for these rules. Recovery used to be read from the
  // rule's per-server match stamp alone: a stamp lost to a concurrent
  // evaluation (its write is a compare-and-set) or cleared by an edit of the
  // rule left the incident open for good, with nothing to close it.
  const openFingerprints = new Set(
    (await prisma.alertIncident.findMany({
      where: { status: { in: ["OPEN", "ACKNOWLEDGED"] }, serverId: { not: null }, rule: { enabled: true, ...ruleScope } },
      select: { fingerprint: true },
    })).map((incident) => incident.fingerprint),
  );
  const context = {
    servers: health.servers, openFingerprints, serverIdsForTeam: teamServerIds(options?.claim), session: options?.session, claim: options?.claim,
  };

  for (const rule of liveRules) {
    options?.claim?.signal.throwIfAborted();
    if (isNowInAlertSilenceWindow(rule.silenceWindows)) continue;

    try {
      await evaluateAlertRule(rule, context);
    } catch (error) {
      if (options?.claim?.signal.aborted || error instanceof LeaseLostError || isAbortError(error)) {
        throw error;
      }
      alertEvalLogger.error("alert rule evaluation failed; continuing with remaining rules", error, {
        ruleId: rule.id,
        teamId: rule.teamId,
      });
    }
  }

  await finish();
}
