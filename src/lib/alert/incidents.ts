/**
 * Alert incidents — multi-level escalation, on-call routing, acknowledgement.
 *
 * Lifecycle:
 *   OPEN (level 1 fire) → ACKNOWLEDGED (human confirm)
 *                       → OPEN level 2+ (escalation after N minutes without ack)
 *                       → RESOLVED (metric recovered)
 *
 * On-call users (rule.onCallUserIds) receive in-app first; empty = notification:manage admins.
 */
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { liveCustomerRowsWhere, rawServerScope, seesAllCustomers, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { isNowInAlertSilenceWindow } from "@/lib/health/service-types";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { createLogger } from "@/lib/logging";
import { checkSamplingClaim, withSamplingClaim, type SamplingClaim } from "@/lib/monitoring/sampling-claim";
import { getRuntimeSettingNumber } from "@/lib/settings/runtime";
import { configurationDigest, verifiedRuleChannels } from "./channel-grants";
import { encodeDeliveryIntent, intentKey, readDeliveryIntent } from "./delivery-intent";
import { deliveryState, dispatchEscalationNotice, initialDeliveryState, notifyMaxAttempts } from "./incident-delivery";
import { canAlertRuleTargetTeam } from "./rule-scope";

export {
  acknowledgeAlertIncident,
  decodeAlertIncidentCursor,
  encodeAlertIncidentCursor,
  hasAlertOnCallDuty,
  listAlertIncidents,
  resolveAlertIncidentManually,
  type AlertIncidentCursor,
} from "./incident-access";
export type { AlertDispatchResult } from "./incident-channels";
export type { AlertFireInput } from "./incident-delivery";
export { buildAlertFingerprint, openOrRefreshAlertIncident, resolveAlertIncident } from "./incident-lifecycle";

const logger = createLogger("alert:incidents");

/** Persist bounded sweep progress per scope. A slower evaluator cannot rewind a newer cursor. */
async function scanCursor(kind: string, scope: Record<string, unknown> | undefined, claim?: SamplingClaim) {
  const key = `alerts.scan.${kind}.${createHash("sha256").update(JSON.stringify(scope ?? {})).digest("hex")}`;
  const prior = await prisma.setting.findUnique({ where: { key }, select: { value: true } });
  return {
    afterId: prior?.value,
    async finish(afterId?: string) {
      if (!prior && !afterId) return;
      await withSamplingClaim(claim, async (tx) => {
        if (prior) {
          const where = { key, value: prior.value };
          if (afterId) await tx.setting.updateMany({ where, data: { value: afterId } });
          else await tx.setting.deleteMany({ where });
        } else if (afterId) {
          await tx.setting.createMany({ data: { key, value: afterId }, skipDuplicates: true });
        }
      });
    },
  };
}

/**
 * Resolve incidents that no evaluation can reach any more. `evaluateAlerts`
 * looks at enabled rules and, for each, at the existing, enabled servers the
 * rule covers, under the rule's current metric. An incident outside that can
 * never recover on its own:
 *
 * - its server was deleted or disabled: it kept escalating to L3 and paging
 *   on-call, and once the server row is gone team operators cannot even
 *   acknowledge it (the ownership check in {@link acknowledgeAlertIncident});
 * - its rule was disabled: it stayed open, with no escalation and no way to
 *   close it;
 * - its rule watches another metric now (the fingerprint holds the metric), or
 *   the server was taken off the rule's list or moved to another customer: it
 *   stayed open and escalated to L3.
 *
 * Marking them RESOLVED without a notice lets the queue heal itself; when the
 * rule or server comes back and still breaches, evaluateAlerts opens the
 * incident again.
 *
 * A server that merely went *offline* is untouched — its row still exists and is
 * enabled (`enabled` is the monitoring intent, not liveness), which is exactly
 * what `server_offline` incidents track. Fleet incidents (serverId = null) are
 * also never touched: they are not bound to a single host. `ruleTeamWhere`
 * scopes cleanup to one tenant when invoked from a manual, team-scoped trigger.
 */
export async function resolveOrphanedAlertIncidents(options?: {
  claim?: SamplingClaim;
  ruleTeamWhere?: Record<string, unknown>;
  session?: TeamSession;
}): Promise<{ resolved: number }> {
  const ruleFilter =
    options?.ruleTeamWhere && Object.keys(options.ruleTeamWhere).length > 0
      ? { rule: options.ruleTeamWhere }
      : {};
  const scopedSession = options?.session && !seesAllCustomers(options.session) ? options.session : undefined;
  let resolved = 0;
  const cursor = await scanCursor("orphans", options?.ruleTeamWhere, options?.claim);
  let afterId = cursor.afterId;
  // Keyset by id. Resuming from a cursor row skipped the row after it whenever
  // that cursor row had just been resolved: it no longer matched the status
  // filter, so the "skip the cursor row" step dropped a real one instead.
  for (let page = 0; page < 50; page += 1) {
    options?.claim?.signal.throwIfAborted();
    const active = await prisma.alertIncident.findMany({
      where: {
        status: { in: ["OPEN", "ACKNOWLEDGED"] },
        serverId: { not: null },
        ...ruleFilter,
        ...(afterId ? { id: { gt: afterId } } : {}),
      },
      select: {
        id: true, createdAt: true, serverId: true, metric: true,
        rule: { select: { enabled: true, metric: true, serverIds: true, teamId: true, team: { select: { deletedAt: true } } } },
      },
      take: 500,
      orderBy: { id: "asc" },
    });
    if (active.length === 0) { afterId = undefined; break; }
    afterId = active[active.length - 1]!.id;

    const serverIds = Array.from(new Set(active.map((i) => i.serverId).filter((v): v is string => Boolean(v))));
    const live = serverIds.length
      ? await prisma.server.findMany({
          where: { id: { in: serverIds }, enabled: true, ...liveCustomerRowsWhere() },
          select: { id: true, teamId: true },
        })
      : [];
    const liveServers = new Map(live.map((s) => [s.id, s]));
    const readableServerIds = scopedSession && serverIds.length
      ? new Set(
          (await prisma.server.findMany({
            where: { id: { in: serverIds }, ...serverTeamWhere(scopedSession) },
            select: { id: true },
          })).map((s) => s.id),
        )
      : null;
    const existingServerIds = scopedSession && serverIds.length
      ? new Set(
          (await prisma.server.findMany({
            where: { id: { in: serverIds } },
            select: { id: true },
          })).map((s) => s.id),
        )
      : null;
    const orphans = active
      .filter((incident) => {
        if (!incident.serverId) return false;
        // Manual evaluation must never modify incidents on existing hosts outside the caller's read grant.
        if (readableServerIds && existingServerIds?.has(incident.serverId) && !readableServerIds.has(incident.serverId)) {
          return false;
        }
        const server = liveServers.get(incident.serverId);
        if (!server) return true;
        const rule = incident.rule;
        if (!rule) return false;
        if (!rule.enabled || rule.team?.deletedAt || rule.metric !== incident.metric) return true;
        if (!canAlertRuleTargetTeam(rule.teamId, server.teamId)) return true;
        return rule.serverIds.length > 0 && !rule.serverIds.includes(incident.serverId);
      });
    if (orphans.length) {
      const reviewed = orphans.map((row) => Prisma.sql`(${row.id}, ${row.createdAt}::timestamp, ${row.rule.teamId}::text)`);
      const hostScopeGuard = scopedSession
        ? Prisma.sql` AND NOT EXISTS (SELECT 1 FROM servers s WHERE s.id = i."serverId" AND NOT (${rawServerScope(scopedSession, "canRead")}))`
        : Prisma.empty;
      resolved += await withSamplingClaim(options?.claim, (tx) => tx.$executeRaw`
        UPDATE alert_incidents i SET status = 'RESOLVED', "resolvedAt" = (now() AT TIME ZONE 'UTC'), "updatedAt" = (now() AT TIME ZONE 'UTC'),
          "pendingNotifyChannels" = ARRAY[]::text[], "nextNotifyAt" = NULL
        FROM alert_rules r, (VALUES ${Prisma.join(reviewed)}) v(id, opened, owner)
        WHERE i.id = v.id AND i."createdAt" = v.opened AND i.status IN ('OPEN', 'ACKNOWLEDGED')
          AND r.id = i."ruleId" AND r."teamId" IS NOT DISTINCT FROM v.owner AND i."serverId" IS NOT NULL${hostScopeGuard}
          AND NOT (r.enabled AND r.metric = i.metric AND (COALESCE(cardinality(r."serverIds"), 0) = 0 OR i."serverId" = ANY(r."serverIds"))
            AND EXISTS (SELECT 1 FROM servers s LEFT JOIN teams t ON t.id = s."teamId"
              WHERE s.id = i."serverId" AND s.enabled AND t."deletedAt" IS NULL AND (r."teamId" IS NULL OR r."teamId" = s."teamId")))`);
    }
    if (active.length < 500) { afterId = undefined; break; }
  }
  await cursor.finish(afterId);
  if (resolved > 0) logger.info("auto-resolved orphaned alert incidents", { resolved });
  return { resolved };
}

/**
 * Escalate OPEN incidents that exceeded rule.escalationMinutes without ack.
 * Level increases by 1 (capped at 3) and re-notifies on-call + admins.
 * Uses conditional updateMany so overlapping workers cannot double-notify the same level.
 *
 * First self-heals orphaned incidents (a deleted or disabled server, a disabled
 * or changed rule) so they stop escalating forever — see
 * {@link resolveOrphanedAlertIncidents}.
 * `ruleTeamWhere` (from a manual, team-scoped trigger) restricts both the orphan
 * sweep and escalation to incidents whose rule is visible to that tenant, so one
 * team's "evaluate now" never drives another team's incident lifecycle.
 */
export async function escalateOverdueAlertIncidents(options?: {
  claim?: SamplingClaim;
  ruleTeamWhere?: Record<string, unknown>;
  session?: TeamSession;
}): Promise<{ escalated: number; notifyFailures: number; orphansResolved: number }> {
  const scopedSession = options?.session && !seesAllCustomers(options.session) ? options.session : undefined;
  const { resolved: orphansResolved } = await resolveOrphanedAlertIncidents(options);
  let escalated = 0;
  // Escalations that reached zero channels — the caller/cron can surface this.
  let notifyFailures = 0;
  const defaultEscalationMinutes = await getRuntimeSettingNumber("alerts.defaultEscalationMinutes").catch(() => 30);
  const maxAttempts = await notifyMaxAttempts();
  const cursor = await scanCursor("escalations", options?.ruleTeamWhere, options?.claim);
  let afterId = cursor.afterId;
  for (let page = 0; page < 20; page += 1) {
    options?.claim?.signal.throwIfAborted();
    const open = await prisma.alertIncident.findMany({
      where: {
        status: "OPEN",
        rule: { AND: [options?.ruleTeamWhere ?? {}, liveCustomerRowsWhere(), { enabled: true }] },
        level: { lt: 3 },
        ...(afterId ? { id: { gt: afterId } } : {}),
      },
      include: { rule: true },
      take: 200,
      orderBy: { id: "asc" },
    });
    if (open.length === 0) { afterId = undefined; break; }

    for (const incident of open) {
      options?.claim?.signal.throwIfAborted();
      if (!incident.rule?.enabled) continue;
      // A silence window promises no in-app notice or webhook: hold the
      // escalation; its anchor is unchanged, so it goes out once the window ends.
      if (isNowInAlertSilenceWindow(incident.rule.silenceWindows ?? [])) continue;
      const minutes = Math.max(1, incident.rule.escalationMinutes ?? defaultEscalationMinutes);
      const anchor = incident.lastNotifiedAt ?? incident.createdAt;
      if (Date.now() - anchor.getTime() < minutes * 60_000) continue;
      if (incident.level >= 3) continue;

      const nextLevel = Math.min(3, incident.level + 1);
      if (incident.serverId) {
        const rule = incident.rule;
        if (rule.metric !== incident.metric || (rule.serverIds.length && !rule.serverIds.includes(incident.serverId))) continue;
        const host = await prisma.server.findFirst({
          where: {
            id: incident.serverId,
            enabled: true,
            ...(rule.teamId ? { teamId: rule.teamId } : {}),
            ...(scopedSession ? serverTeamWhere(scopedSession) : {}),
            ...liveCustomerRowsWhere(),
          },
          select: { id: true },
        });
        if (!host) continue;
      } else if (scopedSession && incident.rule.teamId !== scopedSession.currentTeamId) {
        continue;
      }
      const channels = await verifiedRuleChannels(incident.rule);
      const escalatedAt = new Date();
      if (isNowInAlertSilenceWindow(incident.rule.silenceWindows ?? [], escalatedAt)) continue;
      // A legacy L1 row still has this opening's timestamp. On older L2/L3
      // rows both that timestamp and the original delivery intent may be gone.
      const openedAt = incident.level === 1 ? incident.lastNotifiedAt ?? incident.createdAt
        : (await readDeliveryIntent(incident.ruleId, incident.id, prisma))?.openedAt ?? null;
      // The claim also persists the escalation's delivery intent (every
      // channel pending, attempt 1 claimed), replacing whatever the previous
      // level left pending: the escalation is the notice that matters now, and
      // a channel that missed it is retried by later evaluations like a missed
      // fired notice. At-least-once, as for the fired notice.
      const target = {
        ruleId: incident.ruleId, serverId: incident.serverId, metric: incident.metric,
        teamId: incident.rule.teamId, webhookUrl: incident.rule.webhookUrl, onCallUserIds: incident.rule.onCallUserIds,
        evaluation: { version: configurationDigest(incident.rule), sampledAt: escalatedAt, claim: options?.claim },
      };
      const claimed = await prisma.$transaction(async (tx) => {
        await checkSamplingClaim(tx, options?.claim);
        if (scopedSession && incident.serverId) {
          const allowedHost = await tx.server.findFirst({
            where: {
              id: incident.serverId,
              enabled: true,
              ...(incident.rule.teamId ? { teamId: incident.rule.teamId } : {}),
              ...serverTeamWhere(scopedSession),
              ...liveCustomerRowsWhere(),
            },
            select: { id: true },
          });
          if (!allowedHost) return { count: 0 };
        }
        const res = await tx.alertIncident.updateMany({
          where: {
            id: incident.id, createdAt: incident.createdAt,
            status: "OPEN",
            level: incident.level,
            lastNotifiedAt: incident.lastNotifiedAt,
            rule: { updatedAt: incident.rule.updatedAt, enabled: true, ...liveCustomerRowsWhere() },
          },
          data: {
            level: nextLevel,
            escalatedAt,
            lastNotifiedAt: escalatedAt,
            escalationMinutes: minutes,
            ...initialDeliveryState(escalatedAt, channels),
          },
        });
        if (res.count) {
          const key = intentKey(incident.ruleId, incident.id);
          await tx.$executeRaw`INSERT INTO settings (key, value, "updatedAt") VALUES (${key}, ${encodeDeliveryIntent(target.evaluation.version, openedAt)}, ${incident.createdAt})
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
        }
        return res;
      });
      if (claimed.count !== 1) continue;

      const escalationDispatch = await dispatchEscalationNotice({
        round: { id: incident.id, status: "OPEN", level: nextLevel, lastNotifiedAt: escalatedAt, notifyAttempts: 1 },
        incident, target, openedAt,
        rule: { ...incident.rule, teamId: incident.rule.teamId ?? null },
        level: nextLevel,
        minutes,
      }, channels);
      // Best effort, like the fired notice: losing this write leaves every
      // channel pending, so the escalation is re-sent rather than forgotten.
      try {
        await withSamplingClaim(options?.claim, (tx) => tx.alertIncident.updateMany({
          where: { id: incident.id, status: "OPEN", level: nextLevel, lastNotifiedAt: escalatedAt, notifyAttempts: 1 },
          data: deliveryState(escalatedAt, 1, escalationDispatch, maxAttempts),
        }));
      } catch (error) {
        if (error instanceof LeaseLostError) throw error;
        logger.error("failed to record alert escalation delivery state", {
          incidentId: incident.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      logger.info("alert incident escalated", {
        incidentId: incident.id,
        level: nextLevel,
        ruleId: incident.ruleId,
        delivered: escalationDispatch.delivered,
        failed: escalationDispatch.failed,
      });
      // An escalation nobody received is the failure mode escalation exists to
      // prevent — surface it loudly rather than counting it as a success.
      if (escalationDispatch.delivered.length === 0) {
        logger.error("alert escalation reached no channel", {
          incidentId: incident.id,
          level: nextLevel,
          failed: escalationDispatch.failed,
        });
        notifyFailures += 1;
      }
      escalated += 1;
    }

    afterId = open.length === 200 ? open[open.length - 1]!.id : undefined;
    if (!afterId) break;
  }
  await cursor.finish(afterId);

  return { escalated, notifyFailures, orphansResolved };
}
