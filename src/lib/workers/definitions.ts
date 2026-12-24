/** Canonical startup and display order. Health reads these without loading any worker implementations. */
const definitions = [
  { id: "ai-ops-scan", label: "AI ops daily scan", jobType: "ai.ops.scan" },
  { id: "alert-evaluation", label: "Alert rule evaluation", jobType: "alert.evaluate" },
  { id: "backup", label: "Backup task", jobType: "backup.create / backup.restore / backup.retention" },
  { id: "backup-schedule", label: "Backup schedule dispatch", jobType: "backup-schedule.tick" },
  { id: "command-execution", label: "Command execution", jobType: "command.execution" },
  { id: "command-maintenance", label: "Command maintenance", jobType: "command.maintenance" },
  { id: "cost-snapshot", label: "Daily server fees and budget check", jobType: "cost.snapshot" },
  { id: "health-sampling", label: "Fleet health background sampling", jobType: "health.sample" },
  { id: "traffic-sampling", label: "Background traffic sampling", jobType: "traffic.sample" },
  { id: "service-watch", label: "Watched services check", jobType: "services.watch" },
  { id: "download-execution", label: "Download execution", jobType: "download.execute" },
  { id: "job-maintenance", label: "Orphan job maintenance", jobType: "job.maintenance" },
  { id: "media-scan", label: "Media library scan", jobType: "media.scan" },
  { id: "itsm-outbound", label: "ITSM outbound delivery", jobType: "itsm.outbound" },
  { id: "quick-service", label: "Quick service lifecycle", jobType: "quick_service.lifecycle" },
  { id: "scheduled-task", label: "Scheduled task dispatch", jobType: "scheduled-task.tick" },
  { id: "sftp-sync", label: "SFTP sync", jobType: "storage.sftp-sync" },
  { id: "file-operations", label: "File operations", jobType: "storage.file-operation" },
  { id: "sftp-stale-inventory", label: "SFTP remote inventory periodic verification", jobType: "storage.sftp-stale-inventory" },
  { id: "sync-schedule", label: "Server path sync schedule dispatch", jobType: "sync.schedule.tick" },
  { id: "operation-task-retention", label: "Operation task cross-source retention policy", jobType: "operation-task.retention" },
  { id: "playbook-trigger", label: "Playbook Cron trigger dispatch", jobType: "playbook.trigger.tick" },
  { id: "playbook-run", label: "Durable playbook chain execution", jobType: "playbook.run" },
  { id: "ticket-sla", label: "Ticket SLA escalation", jobType: "ticket.sla-escalate" },
  { id: "vps-backup", label: "Server remote backup", jobType: "vps-backup.create" },
  { id: "vps-backup-schedule", label: "Server remote backup schedule dispatch", jobType: "vps-backup-schedule.tick" },
] as const;

export type WorkerId = (typeof definitions)[number]["id"];
export type WorkerDefinition = { id: WorkerId; label: string; jobType: string };

export function getWorkerDefinitions(): WorkerDefinition[] {
  return definitions.map(definition => ({ ...definition }));
}
