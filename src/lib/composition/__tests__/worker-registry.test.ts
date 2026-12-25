/** @vitest-environment node */
/**
 * What the registry does with its workers: order, start, stop, a stop in the middle of a start. The workers themselves
 * are stand-ins. One that is missing from the lists below is refused by the type of `workers`, or by `toHaveBeenCalled…`
 * when only its `vi.mock` is missing: started for real, it would write into whatever database the tests run on.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { startAiOpsScanWorker, stopAiOpsScanWorkerForTests } from "@/lib/ai/ops/scan-worker";
import { startBackupJobWorker, stopBackupJobWorkerForTests } from "@/lib/backup/job-worker";
import { startBackupScheduleWorker, stopBackupScheduleWorkerForTests } from "@/lib/backup/schedule-worker";
import { startVpsBackupJobWorker, stopVpsBackupForTests } from "@/lib/backup/vps-backup-job-worker";
import { startVpsBackupScheduleWorker, stopVpsBackupScheduleForTests } from "@/lib/backup/vps-backup-schedule-worker";
import { startCommandExecutionWorker, stopCommandExecutionWorkerForTests } from "@/lib/command/execution-worker";
import { startCommandMaintenanceWorker, stopCommandMaintenanceWorkerForTests } from "@/lib/command/worker";
import { startCostSnapshotWorker, stopCostSnapshotWorkerForTests } from "@/lib/cost/snapshot-worker";
import { startDownloadJobWorker, stopDownloadJobWorkerForTests } from "@/lib/downloads/execution-worker";
import { startFileOperationWorker, stopFileOperationWorker } from "@/lib/files/operation-job";
import { startAlertEvaluationWorker, stopAlertEvaluationWorkerForTests } from "@/lib/health/alert-worker";
import { startHealthSamplingWorker, stopHealthSamplingWorkerForTests } from "@/lib/health/sampling-worker";
import { startItsmOutboundWorker, stopItsmOutboundWorkerForTests } from "@/lib/itsm/outbound-worker";
import { startMediaScanWorker, stopMediaScanWorker } from "@/lib/media/scan-job";
import { startTrafficSamplingWorker, stopTrafficSamplingWorkerForTests } from "@/lib/monitoring/traffic-sampling-worker";
import { startOperationTaskRetentionWorker, stopOperationTaskRetentionWorkerForTests } from "@/lib/operation-task/retention-worker";
import { startPlaybookTriggerWorker, stopPlaybookTriggerWorkerForTests } from "@/lib/playbook/trigger-worker";
import { startPlaybookRunWorker, stopPlaybookRunWorkerForTests } from "@/lib/playbook/worker";
import { startQuickServiceJobWorker, stopQuickServiceJobWorkerForTests } from "@/lib/quick-service/job-worker";
import { startScheduledTaskWorker, stopScheduledTaskWorkerForTests } from "@/lib/scheduled-task/worker";
import { startServiceWatchWorker, stopServiceWatchWorkerForTests } from "@/lib/server-services/watch-worker";
import { startSftpStaleInventoryWorker, stopSftpStaleInventoryWorkerForTests } from "@/lib/storage/sftp-stale-inventory-job";
import { startSftpSyncJobWorker, stopSftpSyncJobWorkerForTests } from "@/lib/storage/sftp-sync-job";
import { startSyncScheduleWorker, stopSyncScheduleWorkerForTests } from "@/lib/sync/sync-schedule-worker";
import { startTicketSlaWorker, stopTicketSlaWorkerForTests } from "@/lib/ticket/sla-worker";
import type { WorkerId } from "@/lib/workers/definitions";
import { startJobMaintenanceWorker, stopJobMaintenanceWorkerForTests } from "../maintenance-worker";
import {
  WORKER_REGISTRY, _resetWorkerRegistryForTests, getWorkerStatuses, startAllWorkers, startWorker, stopAllWorkers, stopWorker,
} from "../worker-registry";

vi.mock("@/lib/ai/ops/scan-worker");
vi.mock("@/lib/backup/job-worker");
vi.mock("@/lib/backup/schedule-worker");
vi.mock("@/lib/backup/vps-backup-job-worker");
vi.mock("@/lib/backup/vps-backup-schedule-worker");
vi.mock("@/lib/command/execution-worker");
vi.mock("@/lib/command/worker");
vi.mock("@/lib/cost/snapshot-worker");
vi.mock("@/lib/downloads/execution-worker");
vi.mock("@/lib/files/operation-job");
vi.mock("@/lib/health/alert-worker");
vi.mock("@/lib/health/sampling-worker");
vi.mock("@/lib/itsm/outbound-worker");
vi.mock("@/lib/media/scan-job");
vi.mock("@/lib/monitoring/traffic-sampling-worker");
vi.mock("@/lib/operation-task/retention-worker");
vi.mock("@/lib/playbook/trigger-worker");
vi.mock("@/lib/playbook/worker");
vi.mock("@/lib/quick-service/job-worker");
vi.mock("@/lib/scheduled-task/worker");
vi.mock("@/lib/server-services/watch-worker");
vi.mock("@/lib/storage/sftp-stale-inventory-job");
vi.mock("@/lib/storage/sftp-sync-job");
vi.mock("@/lib/sync/sync-schedule-worker");
vi.mock("@/lib/ticket/sla-worker");
vi.mock("../maintenance-worker");

/** The start and the stop the registry binds each worker to, in the order of the fleet. */
const workers = {
  "ai-ops-scan": [startAiOpsScanWorker, stopAiOpsScanWorkerForTests],
  "alert-evaluation": [startAlertEvaluationWorker, stopAlertEvaluationWorkerForTests],
  backup: [startBackupJobWorker, stopBackupJobWorkerForTests],
  "backup-schedule": [startBackupScheduleWorker, stopBackupScheduleWorkerForTests],
  "command-execution": [startCommandExecutionWorker, stopCommandExecutionWorkerForTests],
  "command-maintenance": [startCommandMaintenanceWorker, stopCommandMaintenanceWorkerForTests],
  "cost-snapshot": [startCostSnapshotWorker, stopCostSnapshotWorkerForTests],
  "health-sampling": [startHealthSamplingWorker, stopHealthSamplingWorkerForTests],
  "traffic-sampling": [startTrafficSamplingWorker, stopTrafficSamplingWorkerForTests],
  "service-watch": [startServiceWatchWorker, stopServiceWatchWorkerForTests],
  "download-execution": [startDownloadJobWorker, stopDownloadJobWorkerForTests],
  "job-maintenance": [startJobMaintenanceWorker, stopJobMaintenanceWorkerForTests],
  "media-scan": [startMediaScanWorker, stopMediaScanWorker],
  "itsm-outbound": [startItsmOutboundWorker, stopItsmOutboundWorkerForTests],
  "quick-service": [startQuickServiceJobWorker, stopQuickServiceJobWorkerForTests],
  "scheduled-task": [startScheduledTaskWorker, stopScheduledTaskWorkerForTests],
  "sftp-sync": [startSftpSyncJobWorker, stopSftpSyncJobWorkerForTests],
  "file-operations": [startFileOperationWorker, stopFileOperationWorker],
  "sftp-stale-inventory": [startSftpStaleInventoryWorker, stopSftpStaleInventoryWorkerForTests],
  "sync-schedule": [startSyncScheduleWorker, stopSyncScheduleWorkerForTests],
  "operation-task-retention": [startOperationTaskRetentionWorker, stopOperationTaskRetentionWorkerForTests],
  "playbook-trigger": [startPlaybookTriggerWorker, stopPlaybookTriggerWorkerForTests],
  "playbook-run": [startPlaybookRunWorker, stopPlaybookRunWorkerForTests],
  "ticket-sla": [startTicketSlaWorker, stopTicketSlaWorkerForTests],
  "vps-backup": [startVpsBackupJobWorker, stopVpsBackupForTests],
  "vps-backup-schedule": [startVpsBackupScheduleWorker, stopVpsBackupScheduleForTests],
} satisfies Record<WorkerId, readonly unknown[]>;
const FLEET = Object.keys(workers) as WorkerId[];
const start = (id: WorkerId) => workers[id][0] as unknown as Mock<() => unknown>;
const stop = (id: WorkerId) => workers[id][1] as unknown as Mock<() => unknown>;
const isStarted = (id: WorkerId) => getWorkerStatuses().find((status) => status.id === id)?.started;

describe("worker registry", () => {
  beforeEach(_resetWorkerRegistryForTests);
  afterEach(_resetWorkerRegistryForTests);

  it("describes all workers in the canonical order, none of them started", () => {
    expect(WORKER_REGISTRY.map((worker) => worker.id)).toEqual(FLEET);
    for (const worker of WORKER_REGISTRY) expect([worker.label, worker.jobType].every(Boolean)).toBe(true);
    expect(getWorkerStatuses().map((status) => status.started)).toEqual(FLEET.map(() => false));
  });

  it("starts every worker once and stops every worker once", async () => {
    const result = await startAllWorkers();
    expect(result).toEqual({ started: FLEET, failed: [] });
    for (const id of FLEET) expect(start(id), id).toHaveBeenCalledOnce();
    stopAllWorkers();
    for (const id of FLEET) expect(stop(id), id).toHaveBeenCalledOnce();
    expect(FLEET.some(isStarted)).toBe(false);
  });

  it("starts a worker once, however often it is asked to, and again after a stop", async () => {
    await startWorker("alert-evaluation");
    await startWorker("alert-evaluation");
    expect(start("alert-evaluation")).toHaveBeenCalledOnce();
    expect(getWorkerStatuses().find((status) => status.id === "alert-evaluation")).toEqual({
      id: "alert-evaluation", label: "Alert rule evaluation", jobType: "alert.evaluate", started: true,
    });
    stopWorker("alert-evaluation");
    expect(stop("alert-evaluation")).toHaveBeenCalledOnce();
    expect(isStarted("alert-evaluation")).toBe(false);
    await startWorker("alert-evaluation");
    expect(start("alert-evaluation")).toHaveBeenCalledTimes(2);
  });

  it("reports a worker that fails to start and starts the others", async () => {
    start("backup").mockImplementation(() => { throw new Error("disk full"); });
    const result = await startAllWorkers();
    expect(result.failed).toEqual([{ id: "backup", error: "disk full" }]);
    expect(result.started).toEqual(FLEET.filter((id) => id !== "backup"));
    expect(FLEET.filter(isStarted)).toEqual(result.started);
  });

  it("refuses a worker nobody knows", async () => {
    await expect(startWorker("not-a-real-worker" as WorkerId)).rejects.toThrow(/Unknown worker/);
    expect(() => stopWorker("not-a-real-worker" as WorkerId)).toThrow(/Unknown worker/);
  });

  it("stops starting workers after a shutdown during staggered startup", async () => {
    const shutdown = new AbortController();
    const result = await startAllWorkers({ signal: shutdown.signal, logger: () => shutdown.abort() });
    expect(result.started).toHaveLength(1);
    expect(result.failed).toEqual([]);
  });

  it("leaves a worker the next fleet started running when an aborted fleet's start of it finishes late", async () => {
    // A restart in the same process: the first fleet is still waiting on this worker's start when it is stopped.
    const lookup = Promise.withResolvers<undefined>();
    start("ai-ops-scan").mockImplementationOnce(() => lookup.promise);
    const restart = new AbortController();
    const first = startAllWorkers({ signal: restart.signal });
    restart.abort();
    stopAllWorkers();
    await startAllWorkers();
    expect(isStarted("ai-ops-scan")).toBe(true);
    stop("ai-ops-scan").mockClear();

    lookup.resolve(undefined);
    await first;

    expect(stop("ai-ops-scan")).not.toHaveBeenCalled();
    expect(isStarted("ai-ops-scan")).toBe(true);
  });

  it("an aborted fleet takes back a start that finished after the stop when no later fleet has the worker", async () => {
    const lookup = Promise.withResolvers<undefined>();
    start("ai-ops-scan").mockImplementationOnce(() => lookup.promise);
    const shutdown = new AbortController();
    const first = startAllWorkers({ signal: shutdown.signal });
    shutdown.abort();
    stopAllWorkers();
    stop("ai-ops-scan").mockClear();

    lookup.resolve(undefined);
    await first;

    expect(stop("ai-ops-scan")).toHaveBeenCalledOnce();
    expect(isStarted("ai-ops-scan")).toBe(false);
  });

  it("an aborted fleet still stops what it started itself", async () => {
    const shutdown = new AbortController();
    start("ai-ops-scan").mockImplementationOnce(async () => { shutdown.abort(); });
    const result = await startAllWorkers({ signal: shutdown.signal });
    expect(result.started).toEqual([]);
    expect(stop("ai-ops-scan")).toHaveBeenCalledOnce();
    expect(isStarted("ai-ops-scan")).toBe(false);
  });
});
