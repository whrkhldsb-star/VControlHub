/** Bind the shared fleet definitions to implementations in the worker process. */
// Both processes load the registry, also one that starts no worker: each must tell submitters that a command ended.
import "./command-outcomes";
import { getWorkerDefinitions, type WorkerDefinition, type WorkerId } from "@/lib/workers/definitions";
import { startAlertEvaluationWorker, stopAlertEvaluationWorkerForTests } from "@/lib/health/alert-worker";
import { startHealthSamplingWorker, stopHealthSamplingWorkerForTests } from "@/lib/health/sampling-worker";
import { startAiOpsScanWorker, stopAiOpsScanWorkerForTests } from "@/lib/ai/ops/scan-worker";
import { startBackupJobWorker, stopBackupJobWorkerForTests } from "@/lib/backup/job-worker";
import { startBackupScheduleWorker, stopBackupScheduleWorkerForTests } from "@/lib/backup/schedule-worker";
import { startCommandExecutionWorker, stopCommandExecutionWorkerForTests } from "@/lib/command/execution-worker";
import { startCommandMaintenanceWorker, stopCommandMaintenanceWorkerForTests } from "@/lib/command/worker";
import { startDownloadJobWorker, stopDownloadJobWorkerForTests } from "@/lib/downloads/execution-worker";
import { startJobMaintenanceWorker, stopJobMaintenanceWorkerForTests } from "./maintenance-worker";
import { startMediaScanWorker, stopMediaScanWorker } from "@/lib/media/scan-job";
import { startQuickServiceJobWorker, stopQuickServiceJobWorkerForTests } from "@/lib/quick-service/job-worker";
import { startScheduledTaskWorker, stopScheduledTaskWorkerForTests } from "@/lib/scheduled-task/worker";
import { startPlaybookRunWorker, stopPlaybookRunWorkerForTests } from "@/lib/playbook/worker";
import { startPlaybookTriggerWorker, stopPlaybookTriggerWorkerForTests } from "@/lib/playbook/trigger-worker";
import { startSftpSyncJobWorker, stopSftpSyncJobWorkerForTests } from "@/lib/storage/sftp-sync-job";
import { startFileOperationWorker, stopFileOperationWorker } from "@/lib/files/operation-job";
import { startSyncScheduleWorker, stopSyncScheduleWorkerForTests } from "@/lib/sync/sync-schedule-worker";
import { startSftpStaleInventoryWorker, stopSftpStaleInventoryWorkerForTests } from "@/lib/storage/sftp-stale-inventory-job";
import { startOperationTaskRetentionWorker, stopOperationTaskRetentionWorkerForTests } from "@/lib/operation-task/retention-worker";
import { startCostSnapshotWorker, stopCostSnapshotWorkerForTests } from "@/lib/cost/snapshot-worker";
import { startVpsBackupJobWorker, stopVpsBackupForTests } from "@/lib/backup/vps-backup-job-worker";
import { startVpsBackupScheduleWorker, stopVpsBackupScheduleForTests } from "@/lib/backup/vps-backup-schedule-worker";
import { startTicketSlaWorker, stopTicketSlaWorkerForTests } from "@/lib/ticket/sla-worker";
import { startTrafficSamplingWorker, stopTrafficSamplingWorkerForTests } from "@/lib/monitoring/traffic-sampling-worker";
import { startItsmOutboundWorker, stopItsmOutboundWorkerForTests } from "@/lib/itsm/outbound-worker";
import { startServiceWatchWorker, stopServiceWatchWorkerForTests } from "@/lib/server-services/watch-worker";

export type WorkerStatus = WorkerDefinition & { started: boolean };
type Lifecycle = { start: () => Promise<unknown>; stop: () => void };

// Resolve the imported functions at invocation time: some workers export a
// singleton's methods, which may not yet be initialized during bundle loading.
const lifecycles: Record<WorkerId, Lifecycle> = {
  "ai-ops-scan": {
    start: () => startAiOpsScanWorker(),
    stop: () => stopAiOpsScanWorkerForTests(),
  },
  "alert-evaluation": {
    start: () => startAlertEvaluationWorker(),
    stop: () => stopAlertEvaluationWorkerForTests(),
  },
  backup: {
    start: async () => { startBackupJobWorker(); },
    stop: () => stopBackupJobWorkerForTests(),
  },
  "backup-schedule": {
    start: () => startBackupScheduleWorker(),
    stop: () => stopBackupScheduleWorkerForTests(),
  },
  "command-execution": {
    start: () => startCommandExecutionWorker(),
    stop: () => stopCommandExecutionWorkerForTests(),
  },
  "command-maintenance": {
    start: () => startCommandMaintenanceWorker(),
    stop: () => stopCommandMaintenanceWorkerForTests(),
  },
  "cost-snapshot": {
    start: () => startCostSnapshotWorker(),
    stop: () => stopCostSnapshotWorkerForTests(),
  },
  "health-sampling": {
    start: () => startHealthSamplingWorker(),
    stop: () => stopHealthSamplingWorkerForTests(),
  },
  "traffic-sampling": {
    start: () => startTrafficSamplingWorker(),
    stop: () => stopTrafficSamplingWorkerForTests(),
  },
  "service-watch": {
    start: () => startServiceWatchWorker(),
    stop: () => stopServiceWatchWorkerForTests(),
  },
  "download-execution": {
    start: () => startDownloadJobWorker(),
    stop: () => stopDownloadJobWorkerForTests(),
  },
  "job-maintenance": {
    start: () => startJobMaintenanceWorker(),
    stop: () => stopJobMaintenanceWorkerForTests(),
  },
  "media-scan": {
    start: () => startMediaScanWorker(),
    stop: () => stopMediaScanWorker(),
  },
  "itsm-outbound": {
    start: () => startItsmOutboundWorker(),
    stop: () => stopItsmOutboundWorkerForTests(),
  },
  "quick-service": {
    start: () => startQuickServiceJobWorker(),
    stop: () => stopQuickServiceJobWorkerForTests(),
  },
  "scheduled-task": {
    start: () => startScheduledTaskWorker(),
    stop: () => stopScheduledTaskWorkerForTests(),
  },
  "sftp-sync": {
    start: () => startSftpSyncJobWorker(),
    stop: () => stopSftpSyncJobWorkerForTests(),
  },
  "file-operations": {
    start: () => startFileOperationWorker(),
    stop: () => stopFileOperationWorker(),
  },
  "sftp-stale-inventory": {
    start: () => startSftpStaleInventoryWorker(),
    stop: () => stopSftpStaleInventoryWorkerForTests(),
  },
  "sync-schedule": {
    start: () => startSyncScheduleWorker(),
    stop: () => stopSyncScheduleWorkerForTests(),
  },
  "operation-task-retention": {
    start: () => startOperationTaskRetentionWorker(),
    stop: () => stopOperationTaskRetentionWorkerForTests(),
  },
  "playbook-trigger": {
    start: () => startPlaybookTriggerWorker(),
    stop: () => stopPlaybookTriggerWorkerForTests(),
  },
  "playbook-run": {
    start: () => startPlaybookRunWorker(),
    stop: () => stopPlaybookRunWorkerForTests(),
  },
  "ticket-sla": {
    start: () => startTicketSlaWorker(),
    stop: () => stopTicketSlaWorkerForTests(),
  },
  "vps-backup": {
    start: async () => { startVpsBackupJobWorker(); },
    stop: () => stopVpsBackupForTests(),
  },
  "vps-backup-schedule": {
    start: async () => { startVpsBackupScheduleWorker(); },
    stop: () => stopVpsBackupScheduleForTests(),
  },
};

export const WORKER_REGISTRY = Object.freeze(
  getWorkerDefinitions().map(definition => ({ ...definition, ...lifecycles[definition.id] })),
);

/** `starts` counts start calls, so a start that finishes late can tell that a later one began meanwhile. */
type RegistryState = Record<WorkerId, { started: boolean; starts?: number }>;

/** Local flags survive hot reloads. Production health uses persistent heartbeats. */
function getRegistryState(): RegistryState {
  const g = globalThis as typeof globalThis & { __vcontrolhubWorkerRegistry?: RegistryState };
  return g.__vcontrolhubWorkerRegistry ??= Object.fromEntries(
    WORKER_REGISTRY.map(({ id }) => [id, { started: false }]),
  ) as RegistryState;
}

/**
 * Resolves true when this call ran the start and no later start of the worker began while it waited. False when the
 * worker was already running, or a later start (a restarted fleet) has it now.
 */
export async function startWorker(id: WorkerId): Promise<boolean> {
  const spec = WORKER_REGISTRY.find((w) => w.id === id);
  if (!spec) throw new Error(`Unknown worker: ${id}`);
  const state = getRegistryState()[id];
  if (state.started) return false;
  const turn = state.starts = (state.starts ?? 0) + 1;
  await spec.start();
  if (state.starts !== turn) return false;
  state.started = true;
  return true;
}

export function stopWorker(id: WorkerId): void {
  const spec = WORKER_REGISTRY.find((w) => w.id === id);
  if (!spec) throw new Error(`Unknown worker: ${id}`);
  spec.stop();
  getRegistryState()[id].started = false;
}

/** Isolate failures so the caller can report every worker that failed startup. */
export async function startAllWorkers(options: {
  logger?: (msg: string, meta?: Record<string, unknown>) => void;
  /** Stagger immediate first ticks so DB-backed workers do not exhaust the transaction pool at boot. */
  betweenWorkerDelayMs?: number;
  signal?: AbortSignal;
} = {}): Promise<{ started: WorkerId[]; failed: Array<{ id: WorkerId; error: string }> }> {
  const log = options.logger ?? (() => {});
  const betweenWorkerDelayMs = Math.max(0, options.betweenWorkerDelayMs ?? 0);
  const started: WorkerId[] = [];
  const failed: Array<{ id: WorkerId; error: string }> = [];
  for (const spec of WORKER_REGISTRY) {
    if (options.signal?.aborted) break;
    try {
      const startedHere = await startWorker(spec.id);
      // Stopped meanwhile: take back only what this fleet started. After a restart in the same process the
      // worker may already belong to the next fleet, whose timer a blind stop cleared.
      if (options.signal?.aborted) { if (startedHere) stopWorker(spec.id); break; }
      started.push(spec.id);
      log("worker started", { id: spec.id, jobType: spec.jobType });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed.push({ id: spec.id, error: message });
      log("worker start failed", { id: spec.id, jobType: spec.jobType, error: message });
    }
    if (betweenWorkerDelayMs > 0 && spec !== WORKER_REGISTRY.at(-1)) {
      await new Promise((resolve) => setTimeout(resolve, betweenWorkerDelayMs));
    }
  }
  return { started, failed };
}

export function stopAllWorkers(): void {
  for (const spec of WORKER_REGISTRY) {
    try {
      stopWorker(spec.id);
    } catch {
      // Keep tearing down the rest of the fleet.
    }
  }
}

export function getWorkerStatuses(): WorkerStatus[] {
  const state = getRegistryState();
  return WORKER_REGISTRY.map(({ id, label, jobType }) => ({ id, label, jobType, started: state[id].started }));
}

export function _resetWorkerRegistryForTests(): void {
  for (const spec of WORKER_REGISTRY) getRegistryState()[spec.id].started = false;
}
