/**
 * Automatic Playbook trigger dispatch.
 *
 * Cron occurrences are materialized through Playbook.nextRunAt and queued by
 * the dedicated tick worker. Metric triggers are evaluated from freshly
 * collected health readings and fire only on a per-server threshold edge.
 * Both paths create PlaybookRun + Job in the same transaction.
 */
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { auditSystemAction } from "@/lib/audit/service";
import { tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";
import { prisma } from "@/lib/db";
import type { ServerHealth } from "@/lib/health/service-types";
import { createLogger } from "@/lib/logging";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { checkSamplingClaim, type SamplingClaim } from "@/lib/monitoring/sampling-claim";

import { queuePlaybookRunWithClient } from "./run-queue";
import type { MetricTriggerConfig, PlaybookStep } from "./types";
import {
  computeNextPlaybookCronRun,
  cronExpressionKey,
  isCronTriggerConfig,
  isMetricTriggerConfig,
  isParkedCronRevision,
  isStalePlaybookCronOccurrence,
  metricMatchesThreshold,
  metricValueForTrigger,
  parseMetricMatchState,
  type StoredCronTriggerConfig,
} from "./trigger-utils";
import { toJsonValue } from "@/lib/db/json";

const MAX_TRIGGER_PLAYBOOKS_PER_TICK = 500;

const logger = createLogger("playbook-trigger");

/**
 * Run one playbook's step of a sweep, logging and skipping it on failure. A
 * playbook whose schedule cannot be computed (an imported expression with no
 * next date, say) threw out of the loop on every tick: the playbooks after it
 * never ran, and a failed initialization stopped every Cron dispatch.
 */
async function forEachPlaybook<T>(playbookId: string, step: string, run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof LeaseLostError) throw error;
    logger.warn("Playbook trigger step failed; continuing with the others", {
      playbookId,
      step,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

type TriggerReading = {
  serverId: string;
  teamId: string | null;
  cpu?: number;
  mem?: number;
  diskMax?: number;
  sampleAt: string;
};

type TriggerQueuePlaybook = {
  id: string;
  name: string;
  steps: unknown;
  chainRetry: number;
  createdById: string | null;
  teamId: string | null;
};

type AuditJsonValue =
  | string
  | number
  | boolean
  | null
  | { [key: string]: AuditJsonValue }
  | AuditJsonValue[];
type AuditDetail = Record<string, AuditJsonValue>;

function queueablePlaybook(row: TriggerQueuePlaybook) {
  return {
    id: row.id,
    name: row.name,
    steps: row.steps as PlaybookStep[],
    chainRetry: row.chainRetry,
    createdById: row.createdById,
    teamId: row.teamId,
  };
}

async function recordTriggerAudit(
  action: "playbook.trigger.cron" | "playbook.trigger.metric",
  context: AuditDetail,
  teamId: string | null,
): Promise<void> {
  // The run/job transaction has already committed at this point. Audit
  // availability must not cause a retry that replays an automatic action.
  try {
    // `teamId` matters: an unstamped row is `teamId: null`, which `teamWhere`
    // treats as shared/legacy data, so the playbook name and the breaching
    // server ids in `readings` would be visible to every tenant.
    await auditSystemAction(action, context, "INFO", teamId);
  } catch {
    // The durable PlaybookRun, Job and trigger context remain observable even
    // if the optional audit write is temporarily unavailable.
  }
}

type CronDispatchOutcome = {
  dispatched: boolean;
  advanced: boolean;
  audit: AuditDetail | null;
  teamId: string | null;
  /** The occurrence was missed by more than the grace window and was not run. */
  skippedStale?: boolean;
  /** The expression has no next date; the schedule was parked. */
  invalidSchedule?: boolean;
};

/** An importer can edit a definition without the lifecycle lock. Never park or rewrite a newer revision. */
async function nextCronRunOrPark(tx: Prisma.TransactionClient, playbook: {
  id: string; updatedAt: Date; nextRunAt: Date | null;
}, config: StoredCronTriggerConfig, now: Date): Promise<Date | null> {
  try {
    return computeNextPlaybookCronRun(config.expression, now);
  } catch (error) {
    const { count } = await tx.playbook.updateMany({
      where: { id: playbook.id, updatedAt: playbook.updatedAt, enabled: true, triggerType: "cron", nextRunAt: playbook.nextRunAt },
      data: { nextRunAt: null, triggerConfig: { ...config, parkedCronExpression: cronExpressionKey(config.expression) } },
    });
    if (count) logger.warn("Playbook cron expression has no next run; schedule parked until it is corrected", {
      playbookId: playbook.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Initialize schedules for Cron playbooks that predate nextRunAt. */
export async function initializeCronPlaybookSchedule(
  playbookId: string,
  now: Date = new Date(),
  claim?: SamplingClaim,
): Promise<boolean> {
  const release = await tryAcquireAdvisoryLock("playbook-lifecycle", playbookId);
  if (!release) return false;
  try {
    return await prisma.$transaction(async (tx) => {
      await checkSamplingClaim(tx, claim);
      const playbook = await tx.playbook.findUnique({ where: { id: playbookId } });
      if (
        !playbook
        || !playbook.enabled
        || playbook.triggerType !== "cron"
        || playbook.nextRunAt !== null
        || !isCronTriggerConfig(playbook.triggerConfig)
        || isParkedCronRevision(playbook.triggerConfig)
      ) {
        return false;
      }
      const config = playbook.triggerConfig;
      const nextRunAt = await nextCronRunOrPark(tx, playbook, config, now);
      if (!nextRunAt) return false;
      const updated = await tx.playbook.updateMany({
        where: {
          id: playbookId,
          updatedAt: playbook.updatedAt,
          enabled: true,
          triggerType: "cron",
          nextRunAt: null,
        },
        data: { nextRunAt, ...(config.parkedCronExpression !== undefined && { triggerConfig: { expression: config.expression } }) },
      });
      return updated.count === 1;
    });
  } finally {
    await release();
  }
}

/**
 * Queue a single due Cron occurrence. The next timestamp, PlaybookRun and
 * durable executor Job commit atomically. On restart we run at most one
 * catch-up occurrence and then move directly to the next future occurrence,
 * avoiding a dangerous burst of historical commands.
 *
 * That one catch-up only runs while it is still recent (the grace window,
 * 30 minutes unless PLAYBOOK_CRON_GRACE_MINUTES says otherwise): a nightly
 * maintenance chain missed by hours is skipped, not fired in the middle of
 * the next working day. The skip is audited as a Cron trigger that did not run.
 *
 * An expression with no computable next date parks the playbook (nextRunAt
 * null) so the page can say its schedule is invalid, instead of the row
 * staying due and failing on every tick.
 */
export async function dispatchDueCronPlaybook(input: {
  playbookId: string;
  dueAt: Date;
  now?: Date;
  claim?: SamplingClaim;
  /** Catch-up window override (tests); defaults to the configured grace. */
  graceMs?: number;
}): Promise<{ dispatched: boolean; advanced: boolean; skippedStale?: boolean; invalidSchedule?: boolean }> {
  const now = input.now ?? new Date();
  const release = await tryAcquireAdvisoryLock("playbook-lifecycle", input.playbookId);
  if (!release) return { dispatched: false, advanced: false };
  try {
    const outcome = await prisma.$transaction(async (tx): Promise<CronDispatchOutcome> => {
      await checkSamplingClaim(tx, input.claim);
      const playbook = await tx.playbook.findUnique({ where: { id: input.playbookId } });
      if (
        !playbook
        || !playbook.enabled
        || playbook.triggerType !== "cron"
        || !playbook.nextRunAt
        || playbook.nextRunAt.getTime() !== input.dueAt.getTime()
        || !isCronTriggerConfig(playbook.triggerConfig)
      ) {
        return {
          dispatched: false,
          advanced: false,
          audit: null as AuditDetail | null,
          teamId: null as string | null,
        };
      }

      const expression = playbook.triggerConfig.expression;
      const due = { id: playbook.id, updatedAt: playbook.updatedAt, enabled: true, triggerType: "cron", nextRunAt: input.dueAt };
      const nextRunAt = await nextCronRunOrPark(tx, playbook, playbook.triggerConfig, now);
      if (!nextRunAt) {
        return {
          dispatched: false,
          advanced: false,
          invalidSchedule: true,
          audit: null,
          teamId: null,
        };
      }
      // Missed by more than the grace window (long downtime): move on without running it.
      const stale = isStalePlaybookCronOccurrence(input.dueAt, now, input.graceMs);
      // A deleted customer's playbook only moves on to its next occurrence: it
      // kept calling its webhooks and sending its notifications (only command
      // steps recheck their requester). Once the customer is restored it runs on
      // schedule again, without a catch-up run for the time it was deleted.
      const customerDeleted = playbook.teamId
        ? (await tx.team.count({ where: { id: playbook.teamId, deletedAt: { not: null } } })) > 0
        : false;
      const advanced = await tx.playbook.updateMany({
        where: due,
        data: customerDeleted || stale ? { nextRunAt } : { nextRunAt, lastTriggeredAt: now },
      });
      if (advanced.count !== 1) {
        return {
          dispatched: false,
          advanced: false,
          audit: null as AuditDetail | null,
          teamId: null as string | null,
        };
      }
      if (customerDeleted) {
        return {
          dispatched: false,
          advanced: true,
          audit: null as AuditDetail | null,
          teamId: null as string | null,
        };
      }

      const scheduledFor = input.dueAt.toISOString();
      if (stale) {
        return {
          dispatched: false,
          advanced: true,
          skippedStale: true,
          teamId: playbook.teamId ?? null,
          audit: {
            playbookId: playbook.id,
            playbookName: playbook.name,
            scheduledFor,
            nextRunAt: nextRunAt.toISOString(),
            expression,
            skipped: true,
            reason: "missed_beyond_grace",
            missedByMinutes: Math.round((now.getTime() - input.dueAt.getTime()) / 60_000),
          },
        };
      }
      const queued = await queuePlaybookRunWithClient({
        client: tx,
        playbook: queueablePlaybook(playbook),
        dryRun: false,
        createdById: playbook.createdById,
        triggerKey: `cron:${expression}:${scheduledFor}`,
        triggerContext: {
          type: "cron",
          expression,
          scheduledFor,
          dispatchedAt: now.toISOString(),
          timeZone: APP_TIME_ZONE,
        },
      });
      return {
        dispatched: queued.created,
        advanced: true,
        teamId: playbook.teamId ?? null,
        audit: {
          playbookId: playbook.id,
          playbookName: playbook.name,
          runId: queued.run.id,
          scheduledFor,
          nextRunAt: nextRunAt.toISOString(),
          expression,
        },
      };
    });
    if ((outcome.dispatched || outcome.skippedStale) && outcome.audit) {
      await recordTriggerAudit("playbook.trigger.cron", outcome.audit, outcome.teamId);
    }
    if (outcome.skippedStale) {
      logger.warn("Skipped a missed playbook cron occurrence beyond the catch-up grace window", {
        playbookId: input.playbookId,
        scheduledFor: input.dueAt.toISOString(),
      });
    }
    return {
      dispatched: outcome.dispatched,
      advanced: outcome.advanced,
      ...(outcome.skippedStale ? { skippedStale: true } : {}),
      ...(outcome.invalidSchedule ? { invalidSchedule: true } : {}),
    };
  } finally {
    await release();
  }
}

export async function initializeUnscheduledCronPlaybooks(now: Date = new Date(), claim?: SamplingClaim): Promise<number> {
  let initialized = 0;
  // Paged by id, not by cursor: an initialized playbook leaves this filter,
  // and a cursor on a row that no longer matches skips the row after it.
  let afterId: string | undefined;
  do {
    const rows: Array<{ id: string; triggerConfig: Prisma.JsonValue }> = await prisma.playbook.findMany({
      where: { enabled: true, triggerType: "cron", nextRunAt: null, ...(afterId ? { id: { gt: afterId } } : {}) },
      select: { id: true, triggerConfig: true },
      orderBy: { id: "asc" },
      take: MAX_TRIGGER_PLAYBOOKS_PER_TICK,
    });
    for (const row of rows) {
      claim?.signal.throwIfAborted();
      // Parked rows still have a null date. Skip this revision before opening a transaction or taking its lock.
      if (!isCronTriggerConfig(row.triggerConfig) || isParkedCronRevision(row.triggerConfig)) continue;
      if (await forEachPlaybook(row.id, "cron-initialize", () => initializeCronPlaybookSchedule(row.id, now, claim))) initialized += 1;
    }
    afterId = rows.length === MAX_TRIGGER_PLAYBOOKS_PER_TICK ? rows[rows.length - 1]!.id : undefined;
  } while (afterId);
  return initialized;
}

export async function dispatchDueCronPlaybooks(now: Date = new Date(), claim?: SamplingClaim): Promise<{
  dispatched: number;
  advanced: number;
}> {
  let dispatched = 0;
  let advanced = 0;
  // Paged by id (see above): a dispatched playbook's next run is in the future
  // and it leaves this filter.
  let afterId: string | undefined;
  do {
    const rows: Array<{ id: string; nextRunAt: Date | null }> = await prisma.playbook.findMany({
      where: {
        enabled: true,
        triggerType: "cron",
        nextRunAt: { not: null, lte: now },
        ...(afterId ? { id: { gt: afterId } } : {}),
      },
      select: { id: true, nextRunAt: true },
      orderBy: { id: "asc" },
      take: MAX_TRIGGER_PLAYBOOKS_PER_TICK,
    });
    for (const row of rows) {
      claim?.signal.throwIfAborted();
      const dueAt = row.nextRunAt;
      if (!dueAt) continue;
      const outcome = await forEachPlaybook(row.id, "cron-dispatch", () => dispatchDueCronPlaybook({
        playbookId: row.id,
        dueAt,
        now,
        claim,
      }));
      if (outcome?.dispatched) dispatched += 1;
      if (outcome?.advanced) advanced += 1;
    }
    afterId = rows.length === MAX_TRIGGER_PLAYBOOKS_PER_TICK ? rows[rows.length - 1]!.id : undefined;
  } while (afterId);
  return { dispatched, advanced };
}

function metricTriggerKey(config: MetricTriggerConfig, transitions: Array<{
  serverId: string;
  sampleAt: string;
}>): string {
  const digest = createHash("sha256")
    .update(JSON.stringify({ metric: config.metric, operator: config.operator, threshold: config.threshold, transitions }))
    .digest("hex");
  return `metric:${config.metric}:${digest}`;
}

/**
 * Evaluate metric triggers from one fresh health collection. Matching is
 * scoped to the playbook's team and records an edge per server; a sustained
 * high CPU value therefore does not enqueue the same remediation every five
 * minutes. Multiple servers crossing in one sample are bundled into one run.
 */
export async function dispatchMetricPlaybooksForHealthOverview(
  servers: ServerHealth[],
  now: Date = new Date(),
  claim?: SamplingClaim,
): Promise<{ dispatched: number; evaluated: number }> {
  const candidates = servers.filter((server) =>
    server.enabled
    && (typeof server.cpu === "number" || typeof server.mem === "number" || typeof server.diskMax === "number"),
  );
  if (candidates.length === 0) return { dispatched: 0, evaluated: 0 };

  const serverRows = await prisma.server.findMany({
    where: { id: { in: candidates.map((server) => server.serverId) } },
    select: { id: true, teamId: true },
  });
  const teamByServerId = new Map(serverRows.map((server) => [server.id, server.teamId ?? null]));
  const readings: TriggerReading[] = candidates.flatMap((server) => {
    const teamId = teamByServerId.get(server.serverId);
    if (teamId === undefined || (server.sampledTeamId !== undefined && server.sampledTeamId !== teamId)) return [];
    const sampledAt = Number.isFinite(Date.parse(server.lastCheck))
      ? new Date(server.lastCheck).toISOString()
      : now.toISOString();
    return [{
      serverId: server.serverId,
      teamId,
      cpu: server.cpu,
      mem: server.mem,
      diskMax: server.diskMax,
      sampleAt: sampledAt,
    }];
  });
  if (readings.length === 0) return { dispatched: 0, evaluated: 0 };

  let dispatched = 0;
  let evaluated = 0;
  let cursor: { id: string } | undefined;
  do {
    claim?.signal.throwIfAborted();
    const playbooks = await prisma.playbook.findMany({
      where: { enabled: true, triggerType: "metric" },
      select: { id: true, teamId: true },
      orderBy: { id: "asc" },
      take: MAX_TRIGGER_PLAYBOOKS_PER_TICK,
      ...(cursor ? { cursor, skip: 1 } : {}),
    });
    for (const playbook of playbooks) {
      claim?.signal.throwIfAborted();
      const teamReadings = readings.filter((reading) => reading.teamId === (playbook.teamId ?? null));
      if (teamReadings.length === 0) continue;
      evaluated += 1;
      if (await forEachPlaybook(playbook.id, "metric-dispatch", () => dispatchMetricPlaybook({ playbookId: playbook.id, readings: teamReadings, now, claim }))) {
        dispatched += 1;
      }
    }
    cursor = playbooks.length === MAX_TRIGGER_PLAYBOOKS_PER_TICK
      ? { id: playbooks[playbooks.length - 1]!.id }
      : undefined;
  } while (cursor);
  return { dispatched, evaluated };
}

async function dispatchMetricPlaybook(input: {
  playbookId: string;
  readings: TriggerReading[];
  claim?: SamplingClaim;
  now: Date;
}): Promise<boolean> {
  const release = await tryAcquireAdvisoryLock("playbook-lifecycle", input.playbookId);
  if (!release) return false;
  try {
    const outcome = await prisma.$transaction(async (tx) => {
      await checkSamplingClaim(tx, input.claim);
      const playbook = await tx.playbook.findUnique({ where: { id: input.playbookId } });
      if (
        !playbook
        || !playbook.enabled
        || playbook.triggerType !== "metric"
        || !isMetricTriggerConfig(playbook.triggerConfig)
      ) {
        return { dispatched: false, audit: null as AuditDetail | null, teamId: null as string | null };
      }

      const teamId = playbook.teamId ?? null;
      const candidates = input.readings.filter((reading) => reading.teamId === teamId);
      if (!candidates.length) return { dispatched: false, audit: null, teamId };
      const hosts = await tx.server.findMany({
        where: { id: { in: candidates.map((reading) => reading.serverId) }, teamId, enabled: true, team: { isNot: { deletedAt: { not: null } } } },
        select: { id: true },
      });
      const live = new Set(hosts.map((host) => host.id));
      const config = playbook.triggerConfig;
      // `input.now` doubles as the prune clock: entries not refreshed within the
      // TTL (deleted servers) are dropped rather than persisted again below.
      const state = parseMetricMatchState(playbook.metricMatchState, input.now);
      const transitions: Array<{ serverId: string; value: number; sampleAt: string }> = [];
      let stateChanged = false;
      for (const reading of candidates) {
        if (!live.has(reading.serverId)) continue;
        const value = metricValueForTrigger(config.metric, reading);
        if (value === undefined || !Number.isFinite(value)) continue;
        const previous = state[reading.serverId];
        const previousAt = previous ? Date.parse(previous.sampleAt) : Number.NEGATIVE_INFINITY;
        const sampleAt = Date.parse(reading.sampleAt);
        if (!Number.isFinite(sampleAt) || sampleAt <= previousAt) continue;

        const breached = metricMatchesThreshold(value, config.operator, config.threshold);
        state[reading.serverId] = { breached, sampleAt: new Date(sampleAt).toISOString(), value };
        stateChanged = true;
        if (breached && !previous?.breached) {
          transitions.push({ serverId: reading.serverId, value, sampleAt: new Date(sampleAt).toISOString() });
        }
      }
      if (!stateChanged) {
        return { dispatched: false, audit: null as AuditDetail | null, teamId: null as string | null };
      }

      if (transitions.length === 0) {
        await tx.playbook.update({
          where: { id: playbook.id },
          data: { metricMatchState: toJsonValue(state) },
        });
        return { dispatched: false, audit: null as AuditDetail | null, teamId: null as string | null };
      }

      const queued = await queuePlaybookRunWithClient({
        client: tx,
        playbook: queueablePlaybook(playbook),
        dryRun: false,
        createdById: playbook.createdById,
        triggerKey: metricTriggerKey(config, transitions.map(({ serverId, sampleAt }) => ({ serverId, sampleAt }))),
        triggerContext: {
          type: "metric",
          metric: config.metric,
          operator: config.operator,
          threshold: config.threshold,
          readings: transitions,
          sampledAt: input.now.toISOString(),
        },
      });
      await tx.playbook.update({
        where: { id: playbook.id },
        data: {
          metricMatchState: toJsonValue(state),
          lastTriggeredAt: input.now,
        },
      });
      await checkSamplingClaim(tx, input.claim);
      return {
        dispatched: queued.created,
        teamId: playbook.teamId ?? null,
        audit: {
          playbookId: playbook.id,
          playbookName: playbook.name,
          runId: queued.run.id,
          metric: config.metric,
          operator: config.operator,
          threshold: config.threshold,
          readings: transitions,
        },
      };
    }, { isolationLevel: "RepeatableRead" });
    if (outcome.dispatched && outcome.audit) {
      await recordTriggerAudit("playbook.trigger.metric", outcome.audit, outcome.teamId);
    }
    return outcome.dispatched;
  } finally {
    await release();
  }
}
