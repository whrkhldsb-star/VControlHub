import { memo } from "react";
import Link from "next/link";
import { ListRow } from "@/components/page-shell";
import { Badge } from "@/components/ui-primitives";
import { ExecutionEvidence } from "@/components/execution-evidence";
import { StatusBadge, type StatusTone } from "@/components/status-badge";
import { formatDateTime } from "@/lib/datetime/format";
import type { Locale, TFn } from "@/lib/i18n/core";
import { getDomainStatusLabel, getJobTypeLabel, getOperationTaskTitle } from "@/lib/i18n/domain-labels";
import type { OperationTask } from "@/lib/operation-task/dto";
import { directCommandHref } from "@/lib/ui/deep-links";

/**
 * globals.css only defines `--tone-bg` for the seven hue names
 * (cyan/emerald/rose/amber/sky/blue/violet), so a hand-rolled
 * `<span data-tone="warning" className="border">` got no background, no border
 * colour and no text colour — all six statuses rendered identically. These names
 * are StatusBadge tones, which map to a real hue and set the classes explicitly.
 */
const statusTone: Record<string, StatusTone> = {
  pending: "warning",
  running: "accent",
  completed: "success",
  failed: "danger",
  cancelled: "neutral",
  paused: "neutral",
};

const riskTone: Record<string, StatusTone> = {
  high: "warning",
  critical: "danger",
};

type TaskRowProps = {
  task: OperationTask;
  t: TFn;
  locale: Locale;
  sourceLabels: Record<string, string>;
  canReadCommands: boolean;
  canReadAudit: boolean;
  onViewEvents: (sourceId: string) => void;
  onInspectCommand: (task: OperationTask) => void;
  onInspectAuditChain: (commandRequestId: string) => void;
  onRequestCancel: (task: OperationTask) => void;
};

export const TaskRow = memo(function TaskRow({
  task,
  t,
  locale,
  sourceLabels,
  canReadCommands,
  canReadAudit,
  onViewEvents,
  onInspectCommand,
  onInspectAuditChain,
  onRequestCancel,
}: TaskRowProps) {
  // Backup rows carry their type and are named by it, so the type is not repeated as a badge.
  const isBackup = task.source === "backup" && Boolean(task.taskType);
  const title = getOperationTaskTitle(t, task);
  // The progress is on the line under the title already: a log that only repeated it ("最近日志 100%") is left out.
  const progress = task.progress?.trim();
  const logLines = (task.logPreview ?? []).filter((line) => line !== progress);
  const meta = [formatDateTime(task.createdAt, locale), task.actor, progress].filter(Boolean).join(" · ");
  const isAwaitingApproval = task.rawStatus === "PENDING_APPROVAL";
  const statusLabel = isAwaitingApproval
    ? getDomainStatusLabel(t, "PENDING_APPROVAL")
    : getDomainStatusLabel(t, task.status);
  const commandId =
    task.commandRequestId ??
    (task.source === "command" || task.source === "scheduled" ? task.sourceId : null);
  const showInspect = Boolean(
    commandId && (task.canInspectCommand ?? (canReadCommands && (task.source === "command" || task.source === "scheduled"))),
  );
  const showRerun = Boolean(commandId && task.canRerunCommand);
  // A command that can be cancelled, or a playbook run that can be stopped (which also cancels its command).
  const showCancel = Boolean((commandId && task.canCancelCommand) || task.playbookRun);

  return (
    <ListRow className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <Badge>{sourceLabels[task.source] ?? task.source}</Badge>
          <StatusBadge tone={statusTone[task.status] ?? "neutral"}>{statusLabel}</StatusBadge>
          {task.riskLevel && riskTone[task.riskLevel] ? (
            <StatusBadge tone={riskTone[task.riskLevel]!}>{task.riskLevel}</StatusBadge>
          ) : null}
          {task.taskType && !isBackup && <Badge>{getJobTypeLabel(t, task.taskType)}</Badge>}
          {task.foldedCount && task.foldedCount > 1 && <Badge tone="accent">{t("operationTasksPage.folded", { count: task.foldedCount })}</Badge>}
          {task.workerId && (
            <StatusBadge
              tone="info"
              title={
                task.workerHeartbeatAt
                  ? t("operationTasksPage.worker.heartbeat", { time: formatDateTime(task.workerHeartbeatAt, locale) })
                  : t("operationTasksPage.worker.noHeartbeat")
              }
            >
              {t("operationTasksPage.worker.label", { id: task.workerId })}
            </StatusBadge>
          )}
        </div>
        <h3 className="ui-title-group mt-2 truncate">{title}</h3>
        <p className="mt-1 text-xs text-[var(--text-muted)]">{meta}</p>
        {task.targetEvidence?.map((target) => (
          <div key={target.id} className="mt-2 text-xs text-[var(--text-muted)]">
            <span className="break-all font-medium">{target.label}</span>
            <ExecutionEvidence target={target} translate={t} />
            {target.succeededAt && (
              <p>{t("serverOverviewDetails.success.command")} · {formatDateTime(target.succeededAt, locale)}</p>
            )}
          </div>
        ))}
        {logLines.length > 0 && (
          <div aria-label={t("operationTasksPage.recentLogsAria", { title })} data-inset className="mt-3 px-3 py-2">
            <div className="text-xs font-medium text-[var(--text-muted)]">{t("operationTasksPage.logs.recent")}</div>
            <ul className="mt-2 space-y-1 text-xs text-[var(--text-secondary)]">
              {logLines.map((line, index) => <li key={`${task.id}-log-${index}`} className="break-words font-mono">{line}</li>)}
            </ul>
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-3 sm:flex-col sm:items-end sm:gap-2">
        {task.source === "job" && task.eventCount && task.eventCount > 0 ? (
          <button
            type="button"
            onClick={() => onViewEvents(task.sourceId)}
            className="text-xs font-medium text-[var(--accent)] hover:opacity-80"
          >
            {t("operationTasksPage.task.viewEvents", { count: task.eventCount })}
          </button>
        ) : null}
        {showInspect ? (
          <button
            type="button"
            onClick={() => onInspectCommand(task)}
            className="text-xs font-medium text-[var(--accent)] hover:opacity-80"
          >
            {t("operationTasksPage.task.inspectOutput")}
          </button>
        ) : null}
        {canReadAudit && commandId ? (
          <button
            type="button"
            onClick={() => onInspectAuditChain(commandId)}
            className="text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            {t("operationTasksPage.task.auditChain")}
          </button>
        ) : null}
        {showRerun ? (
          <Link
            href={directCommandHref({ fromRequestId: commandId! })}
            className="text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            {t("operationTasksPage.task.rerun")}
          </Link>
        ) : null}
        {showCancel ? (
          <button
            type="button"
            onClick={() => onRequestCancel(task)}
            className="text-xs font-medium text-[var(--danger)] hover:opacity-80"
          >
            {task.playbookRun ? t("operationTasksPage.task.stopPlaybookRun") : t("operationTasksPage.task.cancel")}
          </button>
        ) : null}
        {task.href && (
          <Link
            href={task.href}
            className="text-xs font-medium text-[var(--accent)] hover:text-[var(--text-secondary)]"
          >
            {t("operationTasksPage.task.viewSource")}
          </Link>
        )}
      </div>
    </ListRow>
  );
}, (prev, next) =>
  prev.task === next.task &&
  prev.t === next.t &&
  prev.locale === next.locale &&
  prev.sourceLabels === next.sourceLabels &&
  prev.canReadCommands === next.canReadCommands &&
  prev.canReadAudit === next.canReadAudit &&
  prev.onViewEvents === next.onViewEvents &&
  prev.onInspectCommand === next.onInspectCommand &&
  prev.onInspectAuditChain === next.onInspectAuditChain &&
  prev.onRequestCancel === next.onRequestCancel);
