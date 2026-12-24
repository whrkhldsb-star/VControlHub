/**
 * Every background worker, described once, in startup and display order. The registry starts these; the maintenance
 * run takes from them the job types that have a consumer and those whose finished history it prunes; a worker takes
 * its lease from here; the health endpoint shows the label. Plain data, so health reads it without loading a worker.
 */
export type WorkerDescription = {
  readonly id: string;
  readonly label: string;
  /** What the worker claims. A waiting job of a type no worker names is cancelled after a day as having no consumer. */
  readonly jobTypes: readonly [string, ...string[]];
  /** compat(remove by 2027-03-31): a type's spelling before its rename, whose old rows are still known and pruned. */
  readonly formerJobTypes?: readonly string[];
  /** How long one claim may run before another process may take it over. */
  readonly leaseMs?: number;
  /** The maintenance run prunes the completed jobs of these types: they come often and the worker keeps them all. */
  readonly pruneCompleted?: true;
};

const MINUTE = 60_000;

const definitions = [
  { id: "ai-ops-scan", label: "AI ops daily scan", jobTypes: ["ai.ops.scan"], formerJobTypes: ["ai-ops.scan"], leaseMs: 30 * MINUTE },
  { id: "alert-evaluation", label: "Alert rule evaluation", jobTypes: ["alert.evaluate"], leaseMs: MINUTE },
  { id: "backup", label: "Backup task", jobTypes: ["backup.create", "backup.retention", "backup.drill", "backup.offsite-sync"], leaseMs: 30_000, pruneCompleted: true },
  { id: "backup-schedule", label: "Backup schedule dispatch", jobTypes: ["backup-schedule.tick"], leaseMs: 5 * MINUTE },
  { id: "command-execution", label: "Command execution", jobTypes: ["command.execution"], leaseMs: 5 * MINUTE, pruneCompleted: true },
  { id: "command-maintenance", label: "Command maintenance", jobTypes: ["command.maintenance"] },
  { id: "cost-snapshot", label: "Daily server fees and budget check", jobTypes: ["cost.snapshot"], leaseMs: 10 * MINUTE, pruneCompleted: true },
  { id: "health-sampling", label: "Fleet health background sampling", jobTypes: ["health.sample"], leaseMs: 5 * MINUTE },
  { id: "traffic-sampling", label: "Background traffic sampling", jobTypes: ["traffic.sample"], leaseMs: 15 * MINUTE },
  // One short read per marked server, four at a time: a minute or two at most.
  { id: "service-watch", label: "Watched services check", jobTypes: ["services.watch"], leaseMs: 5 * MINUTE },
  { id: "download-execution", label: "Download execution", jobTypes: ["download.execute"], leaseMs: 150 * MINUTE },
  { id: "job-maintenance", label: "Orphan job maintenance", jobTypes: ["job.maintenance"] },
  { id: "media-scan", label: "Media library scan", jobTypes: ["media.scan"], leaseMs: 5 * MINUTE, pruneCompleted: true },
  // A slow or retrying endpoint must not lose its claim and be delivered to twice.
  { id: "itsm-outbound", label: "ITSM outbound delivery", jobTypes: ["itsm.outbound"], leaseMs: 5 * MINUTE, pruneCompleted: true },
  { id: "quick-service", label: "Quick service lifecycle", jobTypes: ["quick_service.lifecycle"], leaseMs: 10 * MINUTE, pruneCompleted: true },
  { id: "scheduled-task", label: "Scheduled task dispatch", jobTypes: ["scheduled-task.tick"], leaseMs: 5 * MINUTE },
  { id: "sftp-sync", label: "SFTP sync", jobTypes: ["storage.sftp-sync"], formerJobTypes: ["sftp.sync"], leaseMs: 5 * MINUTE, pruneCompleted: true },
  { id: "file-operations", label: "File operations", jobTypes: ["storage.file-operation"], leaseMs: 2 * MINUTE, pruneCompleted: true },
  {
    id: "sftp-stale-inventory", label: "SFTP remote inventory periodic verification", jobTypes: ["storage.sftp-stale-inventory"],
    formerJobTypes: ["sftp.stale-inventory"], leaseMs: 5 * MINUTE, pruneCompleted: true,
  },
  { id: "sync-schedule", label: "Server path sync schedule dispatch", jobTypes: ["sync.schedule.tick"], formerJobTypes: ["sync.schedule"], pruneCompleted: true },
  { id: "operation-task-retention", label: "Operation task cross-source retention policy", jobTypes: ["operation-task.retention"], leaseMs: 5 * MINUTE },
  { id: "playbook-trigger", label: "Playbook Cron trigger dispatch", jobTypes: ["playbook.trigger.tick"], leaseMs: 5 * MINUTE },
  { id: "playbook-run", label: "Durable playbook chain execution", jobTypes: ["playbook.run"], leaseMs: 30 * MINUTE },
  { id: "ticket-sla", label: "Ticket SLA escalation", jobTypes: ["ticket.sla-escalate"], leaseMs: 5 * MINUTE },
  // An SSH command and the download of its archive can take ten minutes.
  { id: "vps-backup", label: "Server remote backup", jobTypes: ["vps-backup.create"], leaseMs: 30 * MINUTE, pruneCompleted: true },
  { id: "vps-backup-schedule", label: "Server remote backup schedule dispatch", jobTypes: ["vps-backup-schedule.tick"] },
] as const satisfies readonly WorkerDescription[];

/** The same entries, typed for reading a field every worker may leave out. */
export const WORKER_DESCRIPTIONS: readonly WorkerDescription[] = definitions;

export type WorkerId = (typeof definitions)[number]["id"];
/** A worker that claims jobs under a lease. */
export type LeasedWorkerId = Extract<(typeof definitions)[number], { leaseMs: number }>["id"];
export type WorkerDefinition = { id: WorkerId; label: string; jobType: string };

export function getWorkerDefinitions(): WorkerDefinition[] {
  return definitions.map(({ id, label, jobTypes }) => ({ id, label, jobType: jobTypes.join(" / ") }));
}
