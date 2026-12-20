import { memo } from "react";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { ListRow } from "@/components/page-shell";
import { Badge } from "@/components/ui-primitives";
import { ExecutionEvidence } from "@/components/execution-evidence";
import { StatusBadge, type StatusTone } from "@/components/status-badge";
import { formatDateTime } from "@/lib/datetime/format";
import type { Locale, TFn } from "@/lib/i18n/core";
import { getDomainStatusLabel, getJobTypeLabel, getOperationTaskTitle } from "@/lib/i18n/domain-labels";
import type { OperationTask } from "@/lib/operation-task/dto";
import { commandRequestHref, directCommandHref } from "@/lib/ui/deep-links";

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
  const commandId =
    task.commandRequestId ??
    (task.source === "command" || task.source === "scheduled" ? task.sourceId : null);
  const rejected = task.rawStatus === "REJECTED" && Boolean(commandId);
  const statusLabel = rejected
    ? t("operationTasksPage.task.rejected")
    : getDomainStatusLabel(t, task.rawStatus === "PENDING_APPROVAL" ? task.rawStatus : task.status);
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
          <StatusBadge tone={rejected ? "neutral" : statusTone[task.status] ?? "neutral"}>{statusLabel}</StatusBadge>
          {task.riskLevel && riskTone[task.riskLevel] ? (
            <StatusBadge tone={riskTone[task.riskLevel]!}>
              {t("requestsPage.card.risk", { risk: t(`requestsPage.risk.${task.riskLevel}`) })}
            </StatusBadge>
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
            {!rejected && <ExecutionEvidence target={target} translate={t} />}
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
      <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-col sm:items-end sm:gap-1 max-lg:[&>*]:min-h-11 max-sm:[&>*]:whitespace-normal">
        {task.source === "job" && task.eventCount && task.eventCount > 0 ? (
          <ActionButton size="xs" variant="secondary" onClick={() => onViewEvents(task.sourceId)}>
            {t("operationTasksPage.task.viewEvents", { count: task.eventCount })}
          </ActionButton>
        ) : null}
        {rejected && canReadCommands && commandId ? (
          <ButtonLink
            href={`${commandRequestHref(commandId)}#review-${encodeURIComponent(commandId)}`}
            size="xs" variant="outline"
          >
            {t("operationTasksPage.task.viewReview")}
          </ButtonLink>
        ) : null}
        {!rejected && showInspect ? (
          <ActionButton size="xs" variant="outline" onClick={() => onInspectCommand(task)}>
            {t("operationTasksPage.task.inspectOutput")}
          </ActionButton>
        ) : null}
        {canReadAudit && commandId ? (
          <ActionButton size="xs" variant="ghost" onClick={() => onInspectAuditChain(commandId)}>
            {t("operationTasksPage.task.auditChain")}
          </ActionButton>
        ) : null}
        {showRerun ? (
          <ButtonLink size="xs" variant="secondary" href={directCommandHref({ fromRequestId: commandId! })}>
            {t("operationTasksPage.task.rerun")}
          </ButtonLink>
        ) : null}
        {showCancel ? (
          <ActionButton size="xs" variant="danger" onClick={() => onRequestCancel(task)}>
            {task.playbookRun ? t("operationTasksPage.task.stopPlaybookRun") : t("operationTasksPage.task.cancel")}
          </ActionButton>
        ) : null}
        {task.href && !(rejected && task.source === "command") && (
          <ButtonLink size="xs" variant="ghost" href={task.href}>
            {t("operationTasksPage.task.viewSource")}
          </ButtonLink>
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
