import type { Prisma } from "@prisma/client";
import { tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { checkSamplingClaim, type SamplingClaim } from "@/lib/monitoring/sampling-claim";
import {
  computeNextPlaybookCronRun,
  cronExpressionKey,
  isCronTriggerConfig,
  isParkedCronRevision,
  type StoredCronTriggerConfig,
} from "./trigger-utils";

export const MAX_TRIGGER_PLAYBOOKS_PER_TICK = 500;

export const logger = createLogger("playbook-trigger");

/**
 * Run one playbook's step of a sweep, logging and skipping it on failure. A
 * playbook whose schedule cannot be computed (an imported expression with no
 * next date, say) threw out of the loop on every tick: the playbooks after it
 * never ran, and a failed initialization stopped every Cron dispatch.
 */
export async function forEachPlaybook<T>(playbookId: string, step: string, run: () => Promise<T>): Promise<T | null> {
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

/** An importer can edit a definition without the lifecycle lock. Never park or rewrite a newer revision. */
export async function nextCronRunOrPark(tx: Prisma.TransactionClient, playbook: {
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
