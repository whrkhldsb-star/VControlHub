/**
 * Retention for append-only history tables that had no cleanup path.
 *
 * Each table below gains a row per event and was never pruned: agent jobs
 * (stdout up to 8 MiB per row), playbook runs, sync logs, finished upload
 * sessions, cloud-billing sync runs, and two tables anonymous traffic can
 * write to — share access logs (every public share hit) and ITSM events
 * (every rejected inbound signature). Only terminal rows (and agent jobs that
 * can never change again) older than the table's retention are deleted;
 * in-flight rows are never touched. A settled agent job loses its text after a day.
 *
 * Not here, on purpose: ExecutionLog and ScheduledTaskRun cascade from
 * CommandRequest (pruned by operation-task retention); backup records are
 * pruned with their archives by the backup domain; deployment snapshots and
 * the daily uptime rollups are small, long-lived history users read.
 *
 * LOG_RETENTION_DAYS overrides every table's default; 0 disables pruning.
 */
import { Prisma } from "@prisma/client";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { AGENT_JOB_SETTLED } from "@/lib/server/agent/job-receipts";
import { REDACTED_AGENT_COMMAND } from "@/lib/ssh/agent-transport";

const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH_SIZE = 2_000;
/** At most this many batches per table per sweep, so one huge backlog cannot stall a tick. */
const MAX_BATCHES_PER_TABLE = 10;

type Pruner = {
  /** Default retention in days for this table. */
  days: number;
  /** IDs of up to `take` prunable rows older than `before`, oldest first. */
  find: (before: Date, take: number) => Promise<Array<{ id: string }>>;
  remove: (ids: string[], before: Date) => Promise<{ count: number; error?: string }>;
};

function itsmPruner(days: number, rejected: boolean): Pruner {
  const where = (before: Date): Prisma.ItsmEventWhereInput => ({
    eventType: rejected ? "security.rejected" : { not: "security.rejected" },
    OR: [{ status: { in: ["ok", "ignored"] } }, { status: "error", externalId: null }],
    createdAt: { lt: before },
    payload: { path: ["terminalAtMs"], lt: before.getTime() },
  });
  return {
    days,
    find: (before, take) => prisma.itsmEvent.findMany({
      where: where(before), orderBy: { createdAt: "asc" }, take, select: { id: true },
    }),
    remove: (ids, before) => prisma.itsmEvent.deleteMany({ where: { ...where(before), id: { in: ids } } }),
  };
}

function mediaUploadPruner(days: number, recoveryRequired: boolean): Pruner {
  const where = (before: Date): Prisma.MediaUploadSessionWhereInput => ({
    status: { in: recoveryRequired ? ["FAILED"] : ["COMPLETED", "CANCELLED", "FAILED"] }, recoveryRequired, updatedAt: { lt: before },
  });
  return {
    days,
    find: (before, take) => prisma.mediaUploadSession.findMany({ where: where(before), orderBy: { updatedAt: "asc" }, take, select: { id: true } }),
    remove: async (ids, before) => {
      const { cleanupMediaUploadTempDir } = await import("@/lib/storage/upload-chunks");
      let count = 0;
      let error: string | undefined;
      for (const id of ids) {
        // Hold the eligible row through its idempotent cleanup. A failed rm rolls
        // back the deletion; a concurrent review can win before this claim.
        count += await prisma.$transaction(async tx => {
          const removed = await tx.mediaUploadSession.deleteMany({ where: { ...where(before), id } });
          if (removed.count) await cleanupMediaUploadTempDir(id);
          return removed.count;
        }).catch(cause => { error ??= cause instanceof Error ? cause.message : String(cause); return 0; });
      }
      return { count, error };
    },
  };
}

// Finished jobs, and jobs that will never change again: a pending one past its claim window, or work claimed
// under a credential the server no longer holds. An unacknowledged cancellation the current credential can still
// report blocks transfer until the Agent confirms the remote process stopped, so it stays.
function settledAgentJobs(before: Date) {
  return Prisma.sql`j."createdAt" < ${before} AND ${AGENT_JOB_SETTLED}`;
}

export const LOG_RETENTION_TABLES = {
  serverAgentJob: {
    days: 30,
    find: (before, take) => prisma.$queryRaw<Array<{ id: string }>>`
      SELECT j.id FROM server_agent_jobs j JOIN servers s ON s.id = j."serverId"
      WHERE ${settledAgentJobs(before)} ORDER BY j."createdAt" ASC LIMIT ${take}`,
    remove: async (ids, before) => ({ count: await prisma.$executeRaw`
      DELETE FROM server_agent_jobs j USING servers s
      WHERE s.id = j."serverId" AND j.id IN (${Prisma.join(ids)}) AND ${settledAgentJobs(before)}` }),
  },
  // Nothing reads the text of a settled job, and it can hold a secret its caller did not mark: the text goes first.
  serverAgentJobCommand: {
    days: 1,
    find: (before, take) => prisma.$queryRaw<Array<{ id: string }>>`
      SELECT j.id FROM server_agent_jobs j JOIN servers s ON s.id = j."serverId"
      WHERE ${settledAgentJobs(before)} AND j.command <> ${REDACTED_AGENT_COMMAND} ORDER BY j."createdAt" ASC LIMIT ${take}`,
    remove: async (ids, before) => ({ count: await prisma.$executeRaw`
      UPDATE server_agent_jobs j SET command = ${REDACTED_AGENT_COMMAND} FROM servers s
      WHERE s.id = j."serverId" AND j.id IN (${Prisma.join(ids)}) AND ${settledAgentJobs(before)}` }),
  },
  mediaUploadSession: mediaUploadPruner(30, false),
  mediaUploadRecovery: mediaUploadPruner(90, true),
  playbookRun: {
    days: 90,
    find: (before, take) => prisma.playbookRun.findMany({
      where: { status: { in: ["completed", "failed", "cancelled"] }, createdAt: { lt: before } },
      orderBy: { createdAt: "asc" }, take, select: { id: true },
    }),
    remove: (ids) => prisma.playbookRun.deleteMany({ where: { id: { in: ids } } }),
  },
  syncLog: {
    days: 90,
    find: (before, take) => prisma.syncLog.findMany({
      where: { status: { in: ["COMPLETED", "FAILED"] }, startedAt: { lt: before } },
      orderBy: { startedAt: "asc" }, take, select: { id: true },
    }),
    remove: (ids) => prisma.syncLog.deleteMany({ where: { id: { in: ids } } }),
  },
  // An alert has one row per rule, server and metric, which opens again when it comes back. What this removes are rows
  // nothing will open any more: of servers that were deleted, services no longer watched, metrics taken out of a rule.
  alertIncident: {
    days: 180,
    find: (before, take) => prisma.alertIncident.findMany({
      where: { status: "RESOLVED", resolvedAt: { lt: before } },
      orderBy: { resolvedAt: "asc" }, take, select: { id: true },
    }),
    remove: (ids, before) => prisma.alertIncident.deleteMany({ where: { id: { in: ids }, status: "RESOLVED", resolvedAt: { lt: before } } }),
  },
  itsmEvent: itsmPruner(90, false),
  itsmRejectedEvent: itsmPruner(7, true),
  shareAccessLog: {
    days: 180,
    find: (before, take) => prisma.shareAccessLog.findMany({
      where: { accessedAt: { lt: before } },
      orderBy: { accessedAt: "asc" }, take, select: { id: true },
    }),
    remove: (ids) => prisma.shareAccessLog.deleteMany({ where: { id: { in: ids } } }),
  },
  cloudBillingSyncRun: {
    days: 180,
    find: (before, take) => prisma.cloudBillingSyncRun.findMany({
      where: { status: { not: "running" }, startedAt: { lt: before } },
      orderBy: { startedAt: "asc" }, take, select: { id: true },
    }),
    remove: (ids) => prisma.cloudBillingSyncRun.deleteMany({ where: { id: { in: ids } } }),
  },
} satisfies Record<string, Pruner>;

export type LogRetentionTable = keyof typeof LOG_RETENTION_TABLES;

export type LogRetentionResult = {
  deleted: Partial<Record<LogRetentionTable, number>>;
  /** Tables that still had eligible rows when their batch cap was reached. */
  truncated: LogRetentionTable[];
  failed: Partial<Record<LogRetentionTable, string>>;
};

export async function pruneLogTables(options: { now?: Date; overrideDays?: number | null } = {}): Promise<LogRetentionResult> {
  const now = options.now ?? new Date();
  const override = options.overrideDays === undefined ? config.retention.logRetentionDays : options.overrideDays;
  const result: LogRetentionResult = { deleted: {}, truncated: [], failed: {} };
  for (const [name, pruner] of Object.entries(LOG_RETENTION_TABLES) as Array<[LogRetentionTable, Pruner]>) {
    const days = override ?? pruner.days;
    if (days <= 0) continue;
    const before = new Date(now.getTime() - days * DAY_MS);
    let deleted = 0;
    try {
      for (let batch = 0; batch < MAX_BATCHES_PER_TABLE; batch++) {
        const rows = await pruner.find(before, BATCH_SIZE);
        if (rows.length === 0) break;
        const removed = await pruner.remove(rows.map((row) => row.id), before);
        deleted += removed.count;
        if (removed.error !== undefined) { result.failed[name] = removed.error; break; }
        if (rows.length < BATCH_SIZE) break;
        if (batch === MAX_BATCHES_PER_TABLE - 1) result.truncated.push(name);
      }
    } catch (error) {
      result.failed[name] = error instanceof Error ? error.message : String(error);
    }
    if (deleted > 0) result.deleted[name] = deleted;
  }
  return result;
}
