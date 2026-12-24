/**
 * Job maintenance: every fifteen minutes the steps below clean up after work that crashed, was abandoned or left
 * history behind, across the domains. Each step is one entry of STEPS.
 */
import { getRuntimeSettingNumberStrict } from "@/lib/settings/runtime";

import { config } from "@/lib/config/env";
import { createLogger } from "@/lib/logging";
import { runIntervalTick } from "@/lib/job/drain";
import { cancelOrphanPendingJobs, type OrphanJobOptions } from "@/lib/job/orphan-pending";
import { pruneJobEvents } from "@/lib/job/events";
import { recoverStaleRunningJobs } from "@/lib/job/service";
import {
  pruneCompletedJobsByType,
  pruneTerminalJobs,
} from "@/lib/job/service-maintenance";
import {
  abandonStalePendingVpsBackupRecords,
  abandonStaleRunningVpsBackupRecords,
} from "@/lib/backup/vps-backup-service";
import { abandonStaleRunningBackupRecords } from "@/lib/backup/service";
import { pruneAuditLogs } from "@/lib/audit/retention";
import { removeUnusedConversations } from "@/lib/ai/service";
import { pruneExpiredRevokedSessions } from "@/lib/auth/session-revocation";
import { pruneExpiredExtractionIntents } from "@/lib/files/extraction-journal";
import { pruneInstallReveals } from "@/lib/quick-service/install-reveal";
import { scrubQuickServiceJobPayloadSecrets } from "@/lib/job/terminal-payload";
import { pruneLogTables } from "@/lib/data-retention/log-retention";
import { settleAllNotices } from "@/lib/notification/settled";
import { reconcileStaleRunningDownloadTasks } from "@/lib/downloads/reconcile";
import { recoverInterruptedFinalizations } from "@/lib/upload/finalization-lease";
import { sweepExpiredMediaUploadSessions } from "@/lib/upload/service";
import { sweepExpiredFileAgentCalls } from "@/lib/storage/agent-file-queue";
import { sweepOrphanedUploadStaging } from "@/lib/upload/staging";
import { pruneThumbnailCache } from "@/lib/media/thumbnail-cache";
import { KNOWN_JOB_TYPES, MAINTENANCE_PRUNE_COMPLETED_TYPES } from "./maintenance-job-types";
import { staleJobHandlers } from "./job-recovery";
import { createSingletonIntervalWorker } from "@/lib/workers/singleton-interval-worker";

const logger = createLogger("job-maintenance-worker");

const DEFAULT_INTERVAL_MS = 15 * 60_000;
const WORKER_ID = `${config.app.hostname || "vcontrolhub"}:job-maintenance:${process.pid}`;
const MAINTENANCE_PRUNE_COMPLETED_KEEP_LATEST = 25;

const jobMaintenanceWorker = createSingletonIntervalWorker({
  globalKey: "__vcontrolhubJobMaintenanceWorker",
  resolveIntervalMs: () => DEFAULT_INTERVAL_MS,
  tick: (state) => {
    void runIntervalTick(state, ({ canClaim }) => tick(canClaim));
  },
  onStarted: (_state, intervalMs) => {
    logger.info("job maintenance worker started", { workerId: WORKER_ID, intervalMs });
  },
});

export function abandonOrphanPendingJobs(options?: OrphanJobOptions) {
  return cancelOrphanPendingJobs({
    workerId: WORKER_ID,
    knownTypes: KNOWN_JOB_TYPES,
    // Cancelling an outbox head permanently strands its FIFO successors.
    hardOrphanExemptType: "itsm.outbound",
    async onCancelled(job, tx) {
      if (job.type === "quick_service.lifecycle") await scrubQuickServiceJobPayloadSecrets(job.id, tx);
    },
  }, options);
}

type CanClaim = () => boolean;

const note = (message: string, details: Record<string, unknown>) => logger.info(message, { workerId: WORKER_ID, ...details });
const warn = (message: string, details: Record<string, unknown>) => logger.warn(message, { workerId: WORKER_ID, ...details });
function reportAbandoned(message: string, { abandoned, ids }: { abandoned: number; ids: string[] }) {
  if (abandoned > 0) warn(message, { abandoned, ids });
}

/** In this order, each after the one before; the comment says what would be left behind without it. */
const STEPS: ReadonlyArray<readonly [name: string, run: (canClaim: CanClaim) => Promise<unknown>]> = [
  // A waiting job of a type no worker consumes, or one nobody claimed for a week.
  ["abandon-orphan-pending-jobs", () => abandonOrphanPendingJobs()],
  // Notices of matters closed without passing by their own settlement.
  ["settle-notices", () => settleAllNotices()],
  // One-time views of an installation's secrets past their time.
  ["expire-install-reveals", () => pruneInstallReveals()],
  // An outbox head whose job is gone holds back every event queued behind it.
  ["repair-stranded-itsm-outbox", async (canClaim) => {
    const { repairStrandedItsmOutboxHeads } = await import("@/lib/itsm/outbox");
    if (!canClaim()) return;
    const { repaired } = await repairStrandedItsmOutboxHeads();
    if (repaired > 0) note("repaired stranded ITSM outbox heads", { repaired });
  }],
  // A dead worker's lease holds a concurrency slot, and an attempt-exhausted RUNNING row is claimed by nobody.
  ["recover-stale-running-jobs", async () => {
    const { count, recovered, failed } = await recoverStaleRunningJobs({ handlers: staleJobHandlers, staleBefore: new Date() });
    if (count > 0) warn("recovered stale RUNNING jobs", { recovered: recovered.length, failed: failed.length, recoveredIds: recovered, failedIds: failed });
  }],
  // The job is recovered above, its VPS backup record is not: it would stay RUNNING, failed in fact and undeletable.
  ["abandon-stale-running-vps-backups", async () => reportAbandoned("abandoned stale RUNNING vps backup records", await abandonStaleRunningVpsBackupRecords())],
  // A record stranded before its claim blocks its server's schedule, which counts PENDING and RUNNING records.
  ["abandon-stale-pending-vps-backups", async () => reportAbandoned("abandoned stale PENDING vps backup records", await abandonStalePendingVpsBackupRecords())],
  // Append-only history tables (agent jobs, playbook runs, sync and access logs, ITSM events, upload sessions) have no other cleanup.
  ["prune-log-tables", async () => {
    const pruned = await pruneLogTables();
    if (Object.keys(pruned.deleted).length > 0 || pruned.truncated.length > 0) note("pruned history tables", pruned);
    const failed = Object.keys(pruned.failed);
    if (failed.length > 0) throw new Error(`history prune failed for ${failed.join(", ")}`);
  }],
  // Conversations started without a question.
  ["remove-unused-ai-conversations", async () => {
    const removed = await removeUnusedConversations();
    if (removed > 0) note("removed unused AI conversations", { removed });
  }],
  // A platform backup whose worker died mid-run stays RUNNING, neither voidable nor retryable.
  ["abandon-stale-running-backups", async () => reportAbandoned("abandoned stale RUNNING backup records", await abandonStaleRunningBackupRecords())],
  // A download whose page was closed, or whose relay died, stays RUNNING: ask the server how it ended, never guess by age.
  ["reconcile-stale-running-downloads", async (canClaim) => {
    const reconciled = await reconcileStaleRunningDownloadTasks();
    if (!canClaim()) return;
    const { sweepTerminalRelays } = await import("@/lib/downloads/relay-cleanup");
    if (!canClaim()) return;
    await sweepTerminalRelays();
    if (reconciled.completed > 0 || reconciled.failed > 0) {
      note("reconciled stale RUNNING download tasks", { completed: reconciled.completed, failed: reconciled.failed, ids: reconciled.ids });
    }
  }],
  // File Agent calls nobody answered in time.
  ["sweep-expired-file-agent-calls", () => sweepExpiredFileAgentCalls()],
  // An upload interrupted while it was being finalized keeps all its data for review.
  ["recover-interrupted-upload-finalizations", async () => {
    const recovered = await recoverInterruptedFinalizations();
    if (recovered > 0) warn("upload finalizations require review; retained all data", { recovered });
  }],
  // Uploads abandoned mid-flight leave temporary chunks and session rows.
  ["sweep-expired-upload-sessions", async () => {
    const swept = await sweepExpiredMediaUploadSessions();
    if (swept > 0) note("swept expired media upload sessions", { swept });
  }],
  // Staging is on disk and shared with the web process: what no session owns any more stays until removed here.
  ["sweep-orphaned-upload-staging", async () => {
    const swept = await sweepOrphanedUploadStaging();
    if (swept.directories > 0 || swept.files > 0) note("removed orphaned upload staging data", swept);
  }],
  // Archive extractions whose journal outlived them.
  ["prune-extraction-intents", async () => {
    const pruned = await pruneExpiredExtractionIntents();
    if (pruned.count > 0) note("pruned stale archive extraction intents", { deleted: pruned.count });
  }],
  // Thumbnail keys are one-way hashes, so a deleted or replaced medium never reclaims its file: bound age and count.
  ["prune-thumbnail-cache", async () => {
    const pruned = await pruneThumbnailCache();
    if (pruned.deleted > 0) note("pruned media thumbnail cache", { deleted: pruned.deleted, retained: pruned.retained });
  }],
  // Events older than 30 days go; each job keeps its newest 200, so one chatty job cannot empty another's timeline.
  ["prune-job-events", async () => {
    const olderThan = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const pruned = await pruneJobEvents({ olderThan, keepLatest: 200 });
    if (pruned.count > 0) note("pruned job events", { deleted: pruned.count, olderThan: olderThan.toISOString() });
  }],
  // FAILED and CANCELLED jobs of every type, in batches, for the workers that cannot prune their own.
  ["prune-terminal-jobs", async () => {
    const pruned = await pruneTerminalJobs();
    if (pruned.count > 0) note("pruned terminal (FAILED/CANCELLED) jobs", { deleted: pruned.count });
  }],
  // The completed history of the busy types whose workers keep it all: the newest 25 per type and a day of it stay,
  // so one customer's work cannot evict another's, nor a file operation's request id before its retry.
  ["prune-high-frequency-completed-jobs", async (canClaim) => {
    const olderThan = new Date(Date.now() - 24 * 60 * 60 * 1000);
    let deleted = 0;
    for (const type of MAINTENANCE_PRUNE_COMPLETED_TYPES) {
      if (!canClaim()) break;
      deleted += (await pruneCompletedJobsByType({ type, keepLatest: MAINTENANCE_PRUNE_COMPLETED_KEEP_LATEST, olderThan })).count;
    }
    if (deleted > 0) note("pruned high-frequency completed jobs", { deleted });
  }],
  // A single-device sign-out matters only until that cookie would have expired; its device row goes with it.
  ["prune-revoked-sessions", async () => {
    const pruned = await pruneExpiredRevokedSessions();
    if (pruned.count > 0 || pruned.devices > 0) note("pruned expired session revocations", { deleted: pruned.count, devices: pruned.devices });
  }],
  // The fastest-growing table, in bounded batches; a retention of 0 days keeps everything.
  ["prune-audit-logs", async (canClaim) => {
    const retentionDays = await getRuntimeSettingNumberStrict("retention.auditLogDays");
    if (!canClaim()) return;
    const pruned = await pruneAuditLogs({ retentionDays });
    if (pruned.deleted > 0 || pruned.truncated) {
      note("pruned audit logs", { deleted: pruned.deleted, retentionDays: pruned.retentionDays, truncated: pruned.truncated });
    }
  }],
];

/** A failed step is logged and the next one runs; a shutdown stops between steps. */
async function tick(canClaim: CanClaim) {
  for (const [step, run] of STEPS) {
    if (!canClaim()) return;
    try {
      await run(canClaim);
    } catch (error) {
      logger.error("job maintenance step failed", {
        workerId: WORKER_ID,
        step,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export async function startJobMaintenanceWorker(options?: { intervalMs?: number }) {
  return (await jobMaintenanceWorker.start(options)).state;
}

export function stopJobMaintenanceWorkerForTests() {
  jobMaintenanceWorker.stopForTests();
}
