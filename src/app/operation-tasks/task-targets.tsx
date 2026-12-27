import { StatusBadge } from "@/components/status-badge";
import { commandStatusTone } from "@/lib/command/status-tone";
import type { TFn } from "@/lib/i18n/core";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import type { OperationTask } from "@/lib/operation-task/dto";
import { CommandTargetLabel, describeTargetCounts } from "@/components/command/command-target-results";

/**
 * Where a command ran and how it went there. One server needs only its name, the row's badge says the rest; of several,
 * the servers that say most are named (the failed ones first) under a line that counts them all.
 */
export function TaskTargets({ task, t }: { task: OperationTask; t: TFn }) {
  const targets = task.targetEvidence ?? [];
  if (!targets.length) return null;
  const total = task.targetSummary?.total ?? targets.length;
  const rejected = task.status === "rejected";
  return (
    <div className="mt-2 space-y-1 text-xs text-[var(--text-secondary)]">
      {total > 1 && task.targetSummary && !rejected ? <p className="font-medium">{describeTargetCounts(t, task.targetSummary)}</p> : null}
      <ul className="space-y-1">
        {targets.map((target) => (
          <li key={target.id} className="text-[var(--text-muted)]">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="break-all font-medium text-[var(--text-secondary)]">
                <CommandTargetLabel serverId={target.serverId} label={target.label} status={target.status} outcomeUnknown={target.outcomeUnknown} />
              </span>
              {total > 1 && !rejected ? <StatusBadge size="sm" tone={commandStatusTone(target.status)}>{getDomainStatusLabel(t, target.status)}</StatusBadge> : null}
              {target.status === "FAILED" && target.exitCode !== null ? <span>{t("operationTasksPage.commandDialog.exitCode", { code: target.exitCode })}</span> : null}
              {target.fallbackReason ? (
                <span>{t(target.fallbackReason === "AGENT_UNCLAIMED" ? "serverOverviewDetails.agentUnclaimed" : "serverOverviewDetails.agentUnavailable")}</span>
              ) : null}
            </span>
            {target.outcomeUnknown ? <span className="block text-[var(--warning)]">{t("serverOverviewDetails.unknownResult")}</span> : null}
          </li>
        ))}
        {total > targets.length ? <li className="text-[var(--text-muted)]">{t("operationTasksPage.targets.more", { count: total - targets.length })}</li> : null}
      </ul>
    </div>
  );
}
