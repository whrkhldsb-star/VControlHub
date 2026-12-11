/**
 * Job maintenance — abandon stale PENDING jobs with no known consumer,
 * and finalize stale RUNNING jobs whose lease expired (including attempt-
 * exhausted rows that claimNextJob will never re-claim).
 *
 * Historical migrations / experimental job types (e.g. `playbook.command`)
 * can leave forever-PENDING rows that no worker claims. This keeps the
 * queue honest without reintroducing those dead types.
 */
import { JobStatus } from "@prisma/client";
import { getRuntimeSettingNumberStrict } from "@/lib/runtime-settings/service";

import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { pruneJobEvents } from "@/lib/job/events";
import { recoverStaleRunningJobs } from "@/lib/job/service";
import {
  pruneCompletedJobsByType,
  pruneTerminalJobs,
} from "@/lib/job/service-maintenance";
import { MAX_LEASE_MS } from "@/lib/job/lease";
import {
  abandonStalePendingVpsBackupRecords,
  abandonStaleRunningVpsBackupRecords,
} from "@/lib/backup/vps-backup-service";
import { abandonStaleRunningBackupRecords } from "@/lib/backup/service";
import { pruneAuditLogs } from "@/lib/audit/retention";
import { pruneExpiredRevokedSessions } from "@/lib/auth/session-revocation";
import { pruneExpiredExtractionIntents } from "@/lib/files/extraction-journal";
import { pruneInstallReveals } from "@/lib/quick-service/install-reveal";
import { scrubQuickServiceJobPayloadSecrets } from "@/lib/quick-service/payload-scrub";
import { pruneLogTables } from "@/lib/data-retention/log-retention";
import { reconcileStaleRunningDownloadTasks } from "@/lib/downloads/reconcile";
import { recoverInterruptedFinalizations } from "@/lib/upload/finalization-lease";
import { sweepExpiredMediaUploadSessions } from "@/lib/upload/service";
import { sweepExpiredFileAgentCalls } from "@/lib/storage/agent-file-queue";
import { sweepOrphanedUploadStaging } from "@/lib/upload/staging";
import { pruneThumbnailCache } from "@/lib/media/thumbnail-cache";
import { MEDIA_SCAN_JOB_TYPE } from "@/lib/media/job-type";
import { createSingletonIntervalWorker } from "@/lib/workers/singleton-interval-worker";

const logger = createLogger("job-maintenance-worker");

/**
 * Known durable job types with a consumer. Keep this list explicit — do NOT
 * import WORKER_REGISTRY here (registry imports this module; a cycle causes
 * TDZ failures when Next collects `/api/admin/workers` page data).
 */
const KNOWN_JOB_TYPES = new Set([
  MEDIA_SCAN_JOB_TYPE,
  "backup.create",
  "backup.restore",
  "backup.retention",
  "backup.drill",
  "backup.offsite-sync",
  "backup-schedule.tick",
  "vps-backup.create",
  "vps-backup-schedule.tick",
  "command.execution",
  "command.maintenance",
  "download.execute",
  "playbook.trigger.tick",
  "playbook.run",
  "scheduled-task.tick",
  "health.sample",
  "alert.evaluate",
  "traffic.sample",
  "cost.snapshot",
  "ticket.sla-escalate",
  "itsm.outbound",
  "ai-ops.scan",
  "ai.ops.scan",
  // NOTE: the real type emitted by QUICK_SERVICE_JOB_TYPE uses an underscore.
  // The hyphenated spelling was never enqueued by anything; keeping only it
  // made every real quick-service job look like an "orphan type" and get
  // CANCELLED after 24h instead of the 7d hard-orphan window. Keep both so a
  // historical row of either spelling is still recognised.
  "quick_service.lifecycle",
  "quick-service.lifecycle",
  "storage.sftp-sync",
  "storage.file-operation",
  "sftp.sync",
  "storage.sftp-stale-inventory",
  "sftp.stale-inventory",
  "sync.schedule.tick",
  "sync.schedule",
  "operation-task.retention",
  "job.maintenance",
  "archive-extraction-intent",
]);

const DEFAULT_INTERVAL_MS = 15 * 60_000;
const STALE_PENDING_MS = 24 * 60 * 60 * 1000;
const WORKER_ID = `${config.app.hostname || "vcontrolhub"}:job-maintenance:${process.pid}`;

/**
 * High-frequency job types whose OWN worker does not (or, for forbidden
 * shared-infra modules, cannot) call pruneCompletedJobsByType after handling
 * a job. The maintenance tick prunes their COMPLETED history so the rows
 * stay bounded even when that worker is idle or disabled.
 *
 * Types covered by an in-worker prune call are intentionally absent:
 *   - download.execute, playbook.run (their workers prune after every job)
 *   - alert.evaluate, health.sample, traffic.sample, scheduled-task.tick,
 *     playbook.trigger.tick, ticket.sla-escalate, backup-schedule.tick,
 *     vps-backup-schedule.tick, ai.ops.scan (each worker already prunes)
 */
const MAINTENANCE_PRUNE_COMPLETED_TYPES = [
  MEDIA_SCAN_JOB_TYPE,
  "command.execution",
  "quick_service.lifecycle",
  // Historical hyphenated spelling — see KNOWN_JOB_TYPES note.
  "quick-service.lifecycle",
  "storage.sftp-sync",
  "sftp.sync",
  "storage.file-operation",
  "storage.sftp-stale-inventory",
  "sftp.stale-inventory",
  "backup.create",
  "backup.restore",
  "backup.retention",
  "backup.drill",
  "backup.offsite-sync",
  "vps-backup.create",
  "cost.snapshot",
  "itsm.outbound",
  "sync.schedule.tick",
  "sync.schedule",
] as const;

const MAINTENANCE_PRUNE_COMPLETED_KEEP_LATEST = 25;

type State = { started: boolean; running: boolean; timer: NodeJS.Timeout | null };

const jobMaintenanceWorker = createSingletonIntervalWorker({
  globalKey: "__vcontrolhubJobMaintenanceWorker",
  resolveIntervalMs: () => DEFAULT_INTERVAL_MS,
  tick: (_state, reason) => {
    void tick(reason);
  },
  onStarted: (_state, intervalMs) => {
    logger.info("job maintenance worker started", { workerId: WORKER_ID, intervalMs });
  },
});

function getState(): State {
  return jobMaintenanceWorker.getState();
}

/**
 * Cancel PENDING jobs that are:
 *  - older than 24h, AND
 *  - of an unknown type (no registered consumer), OR
 *  - of a known type but never claimed and older than 7d (hard orphan).
 */
export async function abandonOrphanPendingJobs(options?: {
  olderThanMs?: number;
  hardOrphanMs?: number;
  limit?: number;
}) {
  const olderThanMs = options?.olderThanMs ?? STALE_PENDING_MS;
  const hardOrphanMs = options?.hardOrphanMs ?? 7 * 24 * 60 * 60 * 1000;
  const limit = Math.min(Math.max(options?.limit ?? 100, 1), 500);
  const softCutoff = new Date(Date.now() - olderThanMs);
  const hardCutoff = new Date(Date.now() - hardOrphanMs);

  const eligible = {
    status: JobStatus.PENDING,
    OR: [
      { type: { notIn: [...KNOWN_JOB_TYPES] }, updatedAt: { lt: softCutoff }, availableAt: { lt: softCutoff } },
      // Exempt itsm.outbound outbox heads: cancelling a head permanently strands its FIFO successors.
      { type: { not: "itsm.outbound" }, attempts: 0, startedAt: null, updatedAt: { lt: hardCutoff }, availableAt: { lt: hardCutoff } },
    ],
  };
  const toCancel = await prisma.job.findMany({
    where: eligible, select: { id: true, type: true, updatedAt: true, attempts: true },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }], take: limit,
  });
  if (toCancel.length === 0) return { cancelled: 0, ids: [] as string[] };

  const ids: string[] = [];
  for (const job of toCancel) {
    const updated = await prisma.$transaction(async tx => {
      const result = await tx.job.updateMany({
        where: { ...eligible, id: job.id, updatedAt: job.updatedAt, attempts: job.attempts },
        data: {
          status: JobStatus.CANCELLED,
          cancelledAt: new Date(), completedAt: new Date(),
          errorMessage: KNOWN_JOB_TYPES.has(job.type)
            ? "Stale PENDING job abandoned after 7d without claim"
            : `Orphan job type cancelled (no consumer): ${job.type}`,
          workerId: null,
          workerHeartbeatAt: null,
          leaseExpiresAt: null,
        },
      });
      if (result.count && job.type === "quick_service.lifecycle") await scrubQuickServiceJobPayloadSecrets(job.id, tx);
      return result;
    });
    if (updated.count > 0) ids.push(job.id);
  }

  if (ids.length > 0) {
    logger.warn("abandoned orphan PENDING jobs", {
      workerId: WORKER_ID,
      cancelled: ids.length,
      ids,
      types: [...new Set(toCancel.map((j) => j.type))],
    });
  }
  return { cancelled: ids.length, ids };
}

/**
 * Every sweep below used to share a single try/catch around the whole tick, so
 * the first step that threw (a DB hiccup in the VPS-backup reaper, an
 * unreachable node in the download reconciler) silently skipped the remaining
 * sweeps for that tick — job_events and the thumbnail cache then grew unbounded
 * while the log showed one generic "tick failed". Each step is isolated so a
 * failing sweep is named and the rest still run.
 */
async function runStep(name: string, run: () => Promise<void>) {
  try {
    await run();
  } catch (error) {
    logger.error("job maintenance step failed", {
      workerId: WORKER_ID,
      step: name,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function tick(reason: string) {
  const state = getState();
  if (state.running) return;
  state.running = true;
  try {
    await runStep("abandon-orphan-pending-jobs", async () => {
      await abandonOrphanPendingJobs();
    });
    await runStep("expire-install-reveals", async () => { await pruneInstallReveals(); });

    await runStep("repair-stranded-itsm-outbox", async () => {
      const { repairStrandedItsmOutboxHeads } = await import("@/lib/itsm/outbox");
      const res = await repairStrandedItsmOutboxHeads();
      if (res.repaired > 0) {
        logger.info("repaired stranded ITSM outbox heads", { workerId: WORKER_ID, repaired: res.repaired });
      }
    });

    // Free concurrency slots held by dead workers: re-queue retryable expired
    // leases, terminal-fail attempt-exhausted RUNNING rows. Without this,
    // recoverStaleRunningJobs is only unit-tested and claimNextJob alone cannot
    // clear attempts>=maxAttempts zombies.
    await runStep("recover-stale-running-jobs", async () => {
      const staleBefore = new Date();
      const recovered = await recoverStaleRunningJobs({
        staleBefore,
        // Modern claims always carry leaseExpiresAt. This fallback is only for
        // historical RUNNING rows created before leases were introduced.
        heartbeatStaleBefore: new Date(staleBefore.getTime() - MAX_LEASE_MS),
      });
      if (recovered.count > 0) {
        logger.warn("recovered stale RUNNING jobs", {
          workerId: WORKER_ID,
          recovered: recovered.recovered.length,
          failed: recovered.failed.length,
          recoveredIds: recovered.recovered,
          failedIds: recovered.failed,
        });
      }
    });

    // VpsBackupRecord rows are downstream of the jobs recovered above but are
    // NOT touched by recoverStaleRunningJobs (which only finalizes Job rows).
    // Without this, a worker that dies mid-backup (OOM/SIGKILL, so the in-proc
    // catch never runs) leaves the record stuck RUNNING forever — invisible as a
    // failure and un-deletable (deleteVpsBackupRecord refuses RUNNING rows).
    await runStep("abandon-stale-running-vps-backups", async () => {
      const abandoned = await abandonStaleRunningVpsBackupRecords();
      if (abandoned.abandoned > 0) {
        logger.warn("abandoned stale RUNNING vps backup records", {
          workerId: WORKER_ID,
          abandoned: abandoned.abandoned,
          ids: abandoned.ids,
        });
      }
    });

    // PENDING VpsBackupRecords are stranded when a worker dies/throws BEFORE the
    // PENDING→RUNNING CAS (transient DB error on the pre-claim findUnique/initial
    // heartbeat, or OOM/redeploy in that window). The RUNNING reaper above cannot
    // see them, and an orphaned PENDING row permanently wedges that server's
    // schedule via dispatchDueVpsBackupSchedules' overlap guard (counts
    // PENDING+RUNNING). Mirror of the LOCAL path's stale-PENDING sweep.
    await runStep("abandon-stale-pending-vps-backups", async () => {
      const abandoned = await abandonStalePendingVpsBackupRecords();
      if (abandoned.abandoned > 0) {
        logger.warn("abandoned stale PENDING vps backup records", {
          workerId: WORKER_ID,
          abandoned: abandoned.abandoned,
          ids: abandoned.ids,
        });
      }
    });

    // LOCAL BackupRecords have the same crashed-mid-run gap as VPS: the backup
    // job-worker's own sweep only clears stale PENDING, and a worker killed
    // mid-run (OOM/SIGKILL) strands the record RUNNING forever — un-voidable and
    // un-retryable. Reap them here alongside the VPS RUNNING reaper.
    // Append-only history tables (agent jobs, playbook runs, sync logs, share
    // access logs, ITSM events, finished upload sessions, billing sync runs)
    // had no cleanup path at all; prune their terminal rows past retention.
    await runStep("prune-log-tables", async () => {
      const pruned = await pruneLogTables();
      if (Object.keys(pruned.deleted).length > 0 || pruned.truncated.length > 0) {
        logger.info("pruned history tables", { workerId: WORKER_ID, ...pruned });
      }
      const failed = Object.keys(pruned.failed);
      if (failed.length > 0) throw new Error(`history prune failed for ${failed.join(", ")}`);
    });

    await runStep("abandon-stale-running-backups", async () => {
      const abandoned = await abandonStaleRunningBackupRecords();
      if (abandoned.abandoned > 0) {
        logger.warn("abandoned stale RUNNING backup records", {
          workerId: WORKER_ID,
          abandoned: abandoned.abandoned,
          ids: abandoned.ids,
        });
      }
    });

    // RUNNING DownloadTasks have no in-band reaper. A direct download whose user
    // closed the tab finishes remotely but the row is only reconciled on a manual
    // refresh (route-patch), and a relay whose worker died mid-run sits RUNNING
    // forever. Probe the real remote state (pid/exit marker, or aria2 gid) and
    // finalize only on a definitive answer — never a blind updatedAt timeout,
    // since a large unwatched direct download legitimately has a stale row while
    // curl is still writing.
    await runStep("reconcile-stale-running-downloads", async () => {
      const reconciled = await reconcileStaleRunningDownloadTasks();
      const { sweepTerminalRelays } = await import("@/lib/downloads/relay-cleanup");
      await sweepTerminalRelays();
      if (reconciled.completed > 0 || reconciled.failed > 0) {
        logger.info("reconciled stale RUNNING download tasks", {
          workerId: WORKER_ID,
          completed: reconciled.completed,
          failed: reconciled.failed,
          ids: reconciled.ids,
        });
      }
    });

    // Reclaim temp chunks + session rows from uploads abandoned mid-flight (tab
    // closed / network dropped). The sweep function existed but was never
    // scheduled, so /tmp and mediaUploadSession grew unbounded.
    await runStep("sweep-expired-file-agent-calls", async () => {
      await sweepExpiredFileAgentCalls();
    });
    await runStep("recover-interrupted-upload-finalizations", async () => {
      const recovered = await recoverInterruptedFinalizations();
      if (recovered > 0) logger.warn("upload finalizations require review; retained all data", { workerId: WORKER_ID, recovered });
    });
    await runStep("sweep-expired-upload-sessions", async () => {
      const swept = await sweepExpiredMediaUploadSessions();
      if (swept > 0) {
        logger.info("swept expired media upload sessions", { workerId: WORKER_ID, swept });
      }
    });
    // Staging is on disk and shared with the web process: what no session owns any more stays until removed here.
    await runStep("sweep-orphaned-upload-staging", async () => {
      const swept = await sweepOrphanedUploadStaging();
      if (swept.directories > 0 || swept.files > 0) {
        logger.info("removed orphaned upload staging data", { workerId: WORKER_ID, ...swept });
      }
    });

    await runStep("prune-extraction-intents", async () => {
      const pruned = await pruneExpiredExtractionIntents();
      if (pruned.count > 0) {
        logger.info("pruned stale archive extraction intents", {
          workerId: WORKER_ID,
          deleted: pruned.count,
        });
      }
    });

    // Bound the thumbnail cache: its keys are one-way hashes, so a deleted or
    // re-uploaded media item can never reclaim its own file. Age + count sweep.
    await runStep("prune-thumbnail-cache", async () => {
      const pruned = await pruneThumbnailCache();
      if (pruned.deleted > 0) {
        logger.info("pruned media thumbnail cache", {
          workerId: WORKER_ID,
          deleted: pruned.deleted,
          retained: pruned.retained,
        });
      }
    });

    // Bound job_events growth: drop events older than 30d while always retaining
    // each job's newest events so its timeline stays readable. keepLatest is
    // per job (it used to be a platform-wide budget, where one chatty job could
    // consume all 5000 slots and starve every other job's recent history).
    await runStep("prune-job-events", async () => {
      const olderThan = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const pruned = await pruneJobEvents({ olderThan, keepLatest: 200 });
      if (pruned.count > 0) {
        logger.info("pruned job events", {
          workerId: WORKER_ID,
          deleted: pruned.count,
          olderThan: olderThan.toISOString(),
        });
      }
    });

    // Terminal FAILED/CANCELLED job rows had no cleanup path for types whose
    // worker cannot self-prune (command.execution, storage.*, backup.*, …),
    // so every failed/cancelled row lived forever. Sweep all types at once,
    // batched so a large backlog cannot monopolise the table.
    await runStep("prune-terminal-jobs", async () => {
      const pruned = await pruneTerminalJobs();
      if (pruned.count > 0) {
        logger.info("pruned terminal (FAILED/CANCELLED) jobs", {
          workerId: WORKER_ID,
          deleted: pruned.count,
        });
      }
    });

    // COMPLETED history for the high-frequency types listed above: keep the
    // newest 25 rows per type plus a 24h age floor so one busy customer cannot
    // evict another customer's recent task history or file-operation requestId
    // idempotency rows before they finish inspecting/retrying them.
    await runStep("prune-high-frequency-completed-jobs", async () => {
      const olderThan = new Date(Date.now() - 24 * 60 * 60 * 1000);
      let deleted = 0;
      for (const type of MAINTENANCE_PRUNE_COMPLETED_TYPES) {
        const pruned = await pruneCompletedJobsByType({
          type,
          keepLatest: MAINTENANCE_PRUNE_COMPLETED_KEEP_LATEST,
          olderThan,
        });
        deleted += pruned.count;
      }
      if (deleted > 0) {
        logger.info("pruned high-frequency completed jobs", {
          workerId: WORKER_ID,
          deleted,
        });
      }
    });

    // A single-device sign-out leaves one revoked_session_ids row that only
    // matters until that cookie would have expired; drop the rest.
    await runStep("prune-revoked-sessions", async () => {
      const pruned = await pruneExpiredRevokedSessions();
      if (pruned.count > 0) {
        logger.info("pruned expired session revocations", { workerId: WORKER_ID, deleted: pruned.count });
      }
    });

    // audit_logs had no retention path at all — the fastest-growing table in
    // the schema grew unbounded inside the shared app database. Bounded
    // batches (see pruneAuditLogs) keep the first post-enable sweep from
    // monopolising the table; AUDIT_RETENTION_DAYS=0 disables pruning.
    await runStep("prune-audit-logs", async () => {
      const pruned = await pruneAuditLogs({
        retentionDays: await getRuntimeSettingNumberStrict("retention.auditLogDays"),
      });
      if (pruned.deleted > 0 || pruned.truncated) {
        logger.info("pruned audit logs", {
          workerId: WORKER_ID,
          deleted: pruned.deleted,
          retentionDays: pruned.retentionDays,
          truncated: pruned.truncated,
        });
      }
    });
  } catch (error) {
    // runStep already contains every step, so reaching here means the tick
    // scaffolding itself failed.
    logger.error("job maintenance tick failed", {
      reason,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    state.running = false;
  }
}

export async function startJobMaintenanceWorker(options?: { intervalMs?: number }) {
  return (await jobMaintenanceWorker.start(options)).state;
}

export function stopJobMaintenanceWorkerForTests() {
  jobMaintenanceWorker.stopForTests();
}

/** Test helper */
export function _knownJobTypesForTests() {
  return new Set(KNOWN_JOB_TYPES);
}
