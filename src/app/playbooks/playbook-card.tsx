"use client";

import { memo } from "react";
import Link from "next/link";
import { useI18n } from "@/lib/i18n/use-locale";
import { commandRequestHref } from "@/lib/ui/deep-links";
import type { PlaybookRunDto as RunSummary } from "@/lib/playbook/run-dto";
import { runSource, statusLabelFor, isActiveRunStatus, stepSummaryText } from "./playbook-types";
import type { SerializedPlaybook } from "./playbook-types";
import { ActionButton } from "@/components/action-button";
import { StatusBadge } from "@/components/status-badge";
import { Disclosure } from "@/components/ui/disclosure";
import { formatDateTime } from "@/lib/datetime/format";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";

function stepStatusLabel(t: (k: string) => string, status: string): string {
  const key = `playbooksPage.stepStatus.${status}`;
  const translated = t(key);
  return translated === key ? status : translated;
}

type PlaybookRunHistoryProps = {
  runs: RunSummary[];
  t: (k: string, vars?: Record<string, string | number>) => string;
  /** command:read: a step's command request can be opened (its output lives there). */
  canReadCommands?: boolean;
  /** playbook:run: a queued or running run can be stopped. */
  canRun?: boolean;
  /** The run whose stop request is in flight. */
  cancellingRunId?: string | null;
  onCancelRun?: (run: RunSummary) => void;
};

export function PlaybookRunHistory({ runs, t, canReadCommands = false, canRun = false, cancellingRunId = null, onCancelRun }: PlaybookRunHistoryProps) {
  const { locale } = useI18n();
  return (
    <Disclosure variant="inset" className="mt-3" title={t("playbooksPage.runHistory", { count: runs.length })}>
      <div className="space-y-2">
        {runs.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">{t("playbooksPage.runHistory.empty")}</p>
        ) : (
          runs.map((r) => {
            const source = runSource(r.triggerContext);
            const failedSteps = r.stepResults.filter((sr) => sr.status === "failed");
            // Every step that ran a command: its request holds the per-server output.
            const commandSteps = canReadCommands ? r.stepResults.filter((sr) => sr.commandRequestId) : [];
            return (
              <div key={r.id} className="space-y-1 text-xs text-[var(--text-secondary)]">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusBadge tone={r.status === "failed" ? "danger" : r.status === "completed" ? "success" : "neutral"} size="sm">
                    {statusLabelFor(t, r.status)}{r.dryRun ? ` · ${t("playbooksPage.runHistory.dryRun")}` : ""}
                  </StatusBadge>
                  {source && <span>{t(`playbooksPage.runSource.${source}`)}</span>}
                  <span className="text-[var(--text-muted)]">{formatDateTime(r.startedAt, locale)}
                    {r.completedAt && ` → ${formatDateTime(r.completedAt, locale)}`}
                  </span>
                  {r.stepResults.length > 0 && (
                    <span className="flex items-center gap-0.5">
                      {r.stepResults.map((sr, si) => (
                        <span
                          key={si}
                          title={`${sr.stepId}: ${stepStatusLabel(t, sr.status)}${stepSummaryText(t, sr) ? ` - ${stepSummaryText(t, sr)}` : ""}`}
                          className={`inline-block h-1.5 w-3 rounded-sm ${sr.status === "ok" ? "bg-[var(--success)]" : sr.status === "failed" ? "bg-[var(--danger)]" : sr.status === "dry_run" ? "bg-[var(--accent)]" : "bg-[var(--surface-hover)]"}`}
                        />
                      ))}
                    </span>
                  )}
                  {r.errorMessage && <span className="truncate text-[var(--danger)]">{r.errorMessage}</span>}
                  {canRun && onCancelRun && isActiveRunStatus(r.status) && (
                    <ActionButton size="xs" variant="danger" onClick={() => onCancelRun(r)} disabled={cancellingRunId === r.id}>
                      {cancellingRunId === r.id ? t("playbooksPage.action.stopping") : t("playbooksPage.action.stopRun")}
                    </ActionButton>
                  )}
                </div>
                {failedSteps.length > 0 && (
                  <ul className="space-y-0.5 pl-2 text-xs text-[var(--danger)]">
                    {failedSteps.map((sr, idx) => (
                      <li key={`${sr.stepId}-${idx}`} className="break-words">
                        {sr.stepId}{t("common.colon")}{stepSummaryText(t, sr) || stepStatusLabel(t, sr.status)}
                      </li>
                    ))}
                  </ul>
                )}
                {commandSteps.length > 0 && (
                  <ul className="flex flex-wrap gap-x-3 gap-y-0.5 pl-2" aria-label={t("playbooksPage.runHistory.commandLinks")}>
                    {commandSteps.map((sr, idx) => (
                      <li key={`${sr.stepId}-command-${idx}`}>
                        <Link href={commandRequestHref(sr.commandRequestId!)} className="font-medium text-[var(--accent)] underline underline-offset-2" data-step-command={sr.commandRequestId}>
                          {t("playbooksPage.runHistory.viewCommand", { step: sr.stepId })}
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })
        )}
      </div>
    </Disclosure>
  );
}

type PlaybookCardProps = {
  playbook: SerializedPlaybook;
  runs: RunSummary[] | undefined;
  canRun: boolean;
  canManage: boolean;
  canReadCommands?: boolean;
  busyAction: string | null;
  onCancelRun?: (playbook: SerializedPlaybook, run: RunSummary) => void;
  onTrigger: (id: string, kind: "run" | "dry-run") => void;
  onToggle: (playbook: SerializedPlaybook) => void;
  onClaim: (playbook: SerializedPlaybook) => void;
  onEdit: (playbook: SerializedPlaybook) => void;
  /** A form is open: finish or cancel it before editing another playbook. */
  editDisabled?: boolean;
  onDelete: (playbook: SerializedPlaybook) => void;
};

export const PlaybookCard = memo(function PlaybookCard({
  playbook,
  runs,
  canRun,
  canManage,
  canReadCommands = false,
  busyAction,
  onCancelRun,
  onTrigger,
  onToggle,
  onClaim,
  onEdit,
  editDisabled = false,
  onDelete,
}: PlaybookCardProps) {
  const { t, locale } = useI18n();
  const isRunning = busyAction === `run:${playbook.id}`;
  const isDryRunning = busyAction === `dry-run:${playbook.id}`;
  const isToggling = busyAction === `toggle:${playbook.id}`;
  const isClaiming = busyAction === `claim:${playbook.id}`;
  const isDeleting = busyAction === `delete:${playbook.id}`;
  const playbookRuns = runs ?? [];
  const cancellingRunId = busyAction?.startsWith("cancel-run:") ? busyAction.slice("cancel-run:".length) : null;
  // An enabled Cron playbook always has a next run once saved: none means its expression yields no date.
  const scheduleInvalid = playbook.triggerType === "cron" && playbook.enabled && !playbook.nextRunAt;

  return (
    <article data-card className="p-5 transition-colors duration-150 hover:bg-[var(--surface-elevated)]">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="ui-title-section">{playbook.name}</h2>
            <StatusBadge tone={playbook.enabled ? "success" : "neutral"} size="sm">
              {playbook.enabled ? t("playbooksPage.status.enabled") : t("playbooksPage.status.disabled")}
            </StatusBadge>
            <StatusBadge tone="accent" size="sm">
              {playbook.triggerType === "cron" ? t("playbooksPage.triggerType.cron") : playbook.triggerType === "manual" ? t("playbooksPage.triggerType.manual") : t("playbooksPage.triggerType.metric")}
            </StatusBadge>
            {scheduleInvalid && (
              <StatusBadge tone="danger" size="sm" title={t("playbooksPage.schedule.invalidHint")}>
                {t("playbooksPage.schedule.invalid")}
              </StatusBadge>
            )}
            {!playbook.ownerActive && (
              <StatusBadge tone="warning" size="sm" title={t("playbooksPage.ownerInvalid.hint")}>
                {t("playbooksPage.ownerInvalid")}
              </StatusBadge>
            )}
          </div>
          {playbook.description && (
            <p className="mt-1 text-xs text-[var(--text-secondary)]">{playbook.description}</p>
          )}
          <div className="mt-2 text-xs text-[var(--text-muted)]">
            {t("playbooksPage.stepsAndCreatedAt", { count: playbook.steps.length, time: formatDateTime(playbook.createdAt, locale) })}
          </div>
      {playbook.triggerType === "manual" ? (
        <p className="mt-1 text-xs text-[var(--text-muted)]">
          {t("playbooksPage.manualBehavior")}
        </p>
      ) : playbook.triggerType === "cron" ? (
        <p className={`mt-1 text-xs ${scheduleInvalid ? "text-[var(--danger)]" : "text-[var(--text-muted)]"}`}>
          {scheduleInvalid
            ? t("playbooksPage.schedule.invalidHint")
            : t("playbooksPage.schedule.nextRun", { time: formatDateTime(playbook.nextRunAt, locale), zone: APP_TIME_ZONE })}
        </p>
      ) : (
        <p className="mt-1 text-xs text-[var(--text-muted)]">
          {t("playbooksPage.metricBehavior")}
        </p>
      )}
          <PlaybookRunHistory
            runs={playbookRuns}
            t={t}
            canReadCommands={canReadCommands}
            canRun={canRun}
            cancellingRunId={cancellingRunId}
            onCancelRun={onCancelRun ? (run) => onCancelRun(playbook, run) : undefined}
          />
        </div>
        <div className="flex flex-col gap-2 shrink-0">
          {canRun && (
            <>
              <ActionButton variant="outline"
                onClick={() => onTrigger(playbook.id, "dry-run")}
                disabled={isDryRunning || isRunning}>
                {isDryRunning ? t("playbooksPage.action.dryRunRunning") : t("playbooksPage.action.dryRun")}
              </ActionButton>
              <ActionButton variant="secondary"
                onClick={() => onTrigger(playbook.id, "run")}
                disabled={!playbook.enabled || isRunning || isDryRunning}>
                {isRunning ? t("playbooksPage.action.running") : t("playbooksPage.action.run")}
              </ActionButton>
            </>
          )}
          {canManage && (
            <ActionButton id={`edit-playbook-${playbook.id}`} variant="outline" onClick={() => onEdit(playbook)} disabled={editDisabled}
              title={editDisabled ? t("playbooksPage.action.editBusy") : undefined}>
              {t("playbooksPage.action.edit")}
            </ActionButton>
          )}
          {canManage && (
            <ActionButton variant="outline"
              onClick={() => onToggle(playbook)}
              disabled={isToggling}>
              {isToggling ? t("playbooksPage.action.toggling") : t(playbook.enabled ? "playbooksPage.action.disable" : "playbooksPage.action.enable")}
            </ActionButton>
          )}
          {canManage && canRun && !playbook.ownerActive && (
            <ActionButton variant="secondary"
              onClick={() => onClaim(playbook)}
              disabled={isClaiming}>
              {isClaiming ? t("playbooksPage.action.claiming") : t("playbooksPage.action.claim")}
            </ActionButton>
          )}
          {canManage && (
            <ActionButton variant="danger"
              onClick={() => onDelete(playbook)}
              disabled={isDeleting}>
              {isDeleting ? t("playbooksPage.action.deleting") : t("playbooksPage.action.delete")}
            </ActionButton>
          )}
        </div>
      </div>
    </article>
  );
}, (prev, next) =>
  prev.playbook === next.playbook
  && prev.runs === next.runs
  && prev.canRun === next.canRun
  && prev.canManage === next.canManage
  && prev.canReadCommands === next.canReadCommands
  && prev.onCancelRun === next.onCancelRun
  && prev.busyAction === next.busyAction
  && prev.onTrigger === next.onTrigger
  && prev.onToggle === next.onToggle
  && prev.onClaim === next.onClaim
  && prev.onEdit === next.onEdit
  && prev.editDisabled === next.editDisabled
  && prev.onDelete === next.onDelete
);
