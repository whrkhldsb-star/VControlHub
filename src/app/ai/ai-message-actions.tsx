import { useI18n } from "@/lib/i18n/use-locale";
import { approvalRiskDisplay } from "./ai-automation-mode";
import {
  canRollbackConfig,
  rollbackSourceOf,
  summarizeActionResult,
} from "./ai-hosted-action-utils";
import { Badge } from "@/components/ui-primitives";
import { cn } from "@/lib/ui/cn";
import { AiConfigRollbackButton, AiLiveActionPanel } from "./ai-live-action-panel";
import { useLabel } from "./ai-tool-approval-card";
import type { RollbackState, TrackedAction } from "./hooks/use-hosted-action-tracker";
import type { HostedAction, Message } from "./ai-types";

type ToolFailure = NonNullable<Message["toolFailure"]>;

/** The calls of each assistant message that failed before they had a card, from the tool rows that answer them. */
export function toolFailuresByMessage(messages: readonly Message[]): Map<string, ToolFailure[]> {
  const out = new Map<string, ToolFailure[]>();
  messages.forEach((message, index) => {
    if (message.role !== "assistant") return;
    const failures: ToolFailure[] = [];
    for (let j = index + 1; messages[j]?.role === "tool"; j += 1) {
      const failure = messages[j]!.toolFailure;
      if (failure) failures.push(failure);
    }
    if (failures.length > 0) out.set(message.id, failures);
  });
  return out;
}

/** One line per such call, as a failed card names it: the action, then why it did not run. */
export function AiToolFailures({ failures }: { failures: readonly ToolFailure[] }) {
  const { t } = useI18n();
  const label = useLabel();
  return (
    <ul className="mt-1.5 space-y-1 first:mt-0">
      {failures.map((failure, index) => (
        <li key={index} data-tool-failure="" className="break-words border-l-2 border-[var(--danger-border)] pl-2.5 text-xs">
          <span className="font-medium text-[var(--text-primary)]">
            {failure.actionType ? label(`aiPage.actionType.${failure.actionType}`, failure.actionType) : t("aiPage.toolFailure.unnamed")}
          </span>{" "}
          <span className="text-[var(--danger)]">{t("aiPage.toolFailure.reason", { reason: failure.reason })}</span>
        </li>
      ))}
    </ul>
  );
}

function formatActionResult(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2).slice(0, 1200);
  } catch {
    return raw.slice(0, 1200);
  }
}

function actionStatusClass(status: string): string {
  if (status === "COMPLETED") return "text-[var(--success)]";
  if (status === "FAILED" || status === "REJECTED" || status === "CANCELLED") {
    return "text-[var(--danger)]";
  }
  if (status === "EXECUTING") return "text-[var(--accent)]";
  return "text-[var(--warning)]";
}

type MessageActionsProps = {
  hostedActions: HostedAction[];
  trackedActions: Record<string, TrackedAction>;
  canReviewOwn: boolean;
  canCancel: boolean;
  cancel: (actionId: string) => void;
  onRollbackAction?: (actionId: string, options?: { force?: boolean }) => void;
  rollbackById: Record<string, RollbackState>;
};

export function AiMessageActions({
  hostedActions, trackedActions, canReviewOwn, canCancel, cancel, onRollbackAction, rollbackById,
}: MessageActionsProps) {
  const { t } = useI18n();
  const label = useLabel();
  return (
    <div className="mt-2 space-y-2 border-t border-[var(--border-subtle)] pt-2">
      <div className="text-xs font-medium text-[var(--text-muted)]">
        {t("aiPage.toolActivity")}
      </div>
      {hostedActions.map((action) => {
        const { risk, floor } = approvalRiskDisplay(action, null);
        const tracked = trackedActions[action.id];
        const requested = action.status === "APPROVED" && Boolean(action.commandRequestId);
        return (
          <div
            key={action.id}
            data-hosted-action={action.id}
            className="border-l-2 border-[var(--border)] pl-2.5"
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-medium text-[var(--text-primary)]">
                {label(`aiPage.actionType.${action.actionType}`, action.actionName)}
              </span>
              <span
                className={`text-xs font-semibold ${actionStatusClass(action.status)}`}
              >
                {t(
                  requested
                    ? "aiPage.actionStatus.COMMAND_REQUESTED"
                    : `aiPage.actionStatus.${action.status}`,
                )}
              </span>
              {action.decisionSource ? (
                <Badge tone="neutral">{label(`requestsPage.decisionSource.${action.decisionSource}`, action.decisionSource)}</Badge>
              ) : null}
            </div>
            <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-[var(--text-muted)]">
              <span>{action.actionType}</span>
              <span className={risk === "critical" ? "text-[var(--danger)]" : risk === "high" ? "text-[var(--warning)]" : undefined}>
                {t("aiPage.riskLabel")}
                {label(`aiPage.risk.${risk}`, risk)}
              </span>
              {action.server && (
                <span>
                  {action.server.name} ({action.server.host})
                </span>
              )}
            </div>
            {floor && action.status !== "PENDING_APPROVAL" && <p className="mt-1 text-xs text-[var(--text-secondary)]">
              {t(floor.note, { risk: label(`aiPage.risk.${floor.level}`, floor.level) })}
            </p>}
            {action.errorMessage && (
              <p className="mt-1 break-words text-xs text-[var(--danger)]">
                {action.errorMessage}
              </p>
            )}
            {tracked && (tracked.phase !== "settled" || tracked.live) ? (
              <AiLiveActionPanel
                action={tracked}
                canReviewOwn={canReviewOwn}
                canCancel={canCancel || tracked.phase === "review"}
                onCancel={cancel}
                onRollback={onRollbackAction}
                rollbackState={rollbackById[action.id]}
              />
            ) : onRollbackAction && canRollbackConfig(action) ? (
              <div className="mt-1.5">
                <AiConfigRollbackButton actionId={action.id} state={rollbackById[action.id]} onRollback={onRollbackAction} />
              </div>
            ) : null}
            {onRollbackAction && rollbackSourceOf(action) && action.status === "FAILED" ? (
              <div className="mt-1.5">
                <AiConfigRollbackButton
                  actionId={rollbackSourceOf(action)!}
                  force
                  state={rollbackById[rollbackSourceOf(action)!]}
                  onRollback={onRollbackAction}
                />
              </div>
            ) : null}
            {(() => {
              // What ran, where, and how it ended, as a receipt a person reads at a glance: the command, the
              // server, the exit code and the end of what it printed. The stored result stays below it,
              // folded, for whoever needs every field.
              const summary = summarizeActionResult(action);
              if (!summary) return null;
              const exitCode = typeof summary.exitCode === "number" ? summary.exitCode : null;
              const facts = [
                typeof summary.targets === "number" ? t("aiPage.resultSummary.targets", { count: summary.targets }) : null,
                typeof summary.count === "number" ? t("aiPage.step.resultCount", { count: summary.count }) : null,
                summary.range
                  ? t(summary.range.totalLines === null ? "aiPage.resultSummary.linesUnknown" : "aiPage.resultSummary.lines", {
                      start: summary.range.startLine, end: summary.range.endLine, total: summary.range.totalLines ?? 0,
                    })
                  : null,
                summary.range?.truncated ? t("aiPage.resultSummary.partial") : null,
                summary.redacted ? t("aiPage.resultSummary.redacted") : null,
              ].filter((fact): fact is string => Boolean(fact));
              return (
                <div data-action-summary="" data-inset="" className="mt-1.5 space-y-1.5 p-2 text-xs">
                  {exitCode !== null || facts.length > 0 || action.server ? (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      {exitCode !== null ? (
                        <Badge tone={exitCode === 0 ? "success" : "danger"} data-exit-code={exitCode}>
                          {t("aiPage.live.exitCode", { code: exitCode })}
                        </Badge>
                      ) : null}
                      {action.server ? <span className="min-w-0 truncate text-[var(--text-muted)]">{action.server.name}</span> : null}
                      {facts.length > 0 ? <span className="text-[var(--text-muted)]">{facts.join(t("common.listSeparator"))}</span> : null}
                    </div>
                  ) : null}
                  {summary.command ? (
                    <pre data-action-command="" className="max-h-24 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] text-[var(--text-primary)]">
                      <span aria-hidden className="select-none text-[var(--text-muted)]">$ </span>
                      {summary.command}
                    </pre>
                  ) : null}
                  {summary.output ? (
                    <div>
                      <p className="text-[11px] text-[var(--text-muted)]">{t("aiPage.live.stdout")}</p>
                      <pre data-action-output="" className={cn(
                        "mt-0.5 max-h-32 overflow-auto whitespace-pre-wrap break-all border-l pl-2 font-mono text-[11px] text-[var(--text-secondary)]",
                        exitCode !== null && exitCode !== 0 ? "border-[var(--danger-border)]" : "border-[var(--border)]",
                      )}>{summary.output}</pre>
                    </div>
                  ) : null}
                </div>
              );
            })()}
            {action.result && action.result !== "null" && (
              <details className="mt-1 text-xs">
                <summary className="cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)]">
                  {t("aiPage.actionResult")}
                </summary>
                <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all border-l border-[var(--border)] pl-2 text-xs text-[var(--text-secondary)]">
                  {formatActionResult(action.result)}
                </pre>
              </details>
            )}
          </div>
        );
      })}
    </div>
  );
}
