"use client";

/**
 * A hosted action the page follows after it left its confirmation card: running now (live target status, exit
 * code, masked output, and Cancel while it runs), filed for another reviewer (a receipt that says it has not
 * run, with the link to its request), or final.
 *
 * A multi-server run also shows its rollout (canary first, how many at a time, stop on failure) and, per
 * target, its place in the order and why it was skipped when a canary or target failed. A completed config
 * change offers a one-click rollback: it proposes the restore as a new card, it never runs it by itself.
 */
import { ActionButton, ButtonLink } from "@/components/action-button";
import { Check, Clock, Loader2, RotateCcw, X } from "@/components/icons";
import { Badge } from "@/components/ui-primitives";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { useI18n } from "@/lib/i18n/use-locale";
import { commandRequestHref } from "@/lib/ui/deep-links";
import { cn } from "@/lib/ui/cn";
import { lazy, Suspense } from "react";

import { canRollbackConfig } from "./ai-hosted-action-utils";
import { useLabel } from "./ai-tool-approval-card";
import type { HostedRolloutSummary } from "./ai-types";
import type { RollbackState, TrackedAction } from "./hooks/use-hosted-action-tracker";

const OUTPUT_TAIL_CHARS = 4_000;
const InlineReview = lazy(() => import("@/components/command/review-command-form").then(module => ({ default: module.ReviewCommandForm })));

function tail(text: string | null | undefined): string {
  if (!text) return "";
  return text.length > OUTPUT_TAIL_CHARS ? `…${text.slice(-OUTPUT_TAIL_CHARS)}` : text;
}

/** One click proposes a restore of a config change's backup (a new card to confirm); it never runs it. */
export function AiConfigRollbackButton({
  actionId,
  state = "idle",
  force = false,
  onRollback,
}: {
  actionId: string;
  state?: RollbackState;
  /** Skip the compare-and-swap against what the change wrote (after a rollback refused for a changed file). */
  force?: boolean;
  onRollback: (actionId: string, options?: { force?: boolean }) => void;
}) {
  const { t } = useI18n();
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <ActionButton
        size="xs"
        variant={force ? "danger" : "secondary"}
        icon={<RotateCcw size={12} aria-hidden />}
        loading={state === "pending"}
        disabled={state === "requested"}
        data-config-rollback={force ? "force" : "cas"}
        onClick={() => onRollback(actionId, force ? { force: true } : undefined)}
      >
        {t(force ? "aiPage.rollback.force" : "aiPage.rollback.button")}
      </ActionButton>
      {state === "requested" ? <span className="text-[var(--text-muted)]">{t("aiPage.rollback.requestedHint")}</span> : null}
    </span>
  );
}

/** Canary / concurrency / halt summary of a multi-server run. */
export function AiRolloutSummary({ rollout }: { rollout: HostedRolloutSummary }) {
  const { t } = useI18n();
  const label = useLabel();
  return (
    <div data-rollout="" className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
      <Badge tone="neutral">{t("aiPage.rollout.progress", { completed: rollout.completed, total: rollout.total })}</Badge>
      {rollout.canaryFirst ? <Badge tone="accent">{t("aiPage.multiTarget.canaryOn")}</Badge> : null}
      <Badge tone="neutral">{t("aiPage.multiTarget.concurrency", { count: rollout.maxConcurrency })}</Badge>
      {rollout.failed > 0 ? <Badge tone="danger">{t("aiPage.rollout.failed", { count: rollout.failed })}</Badge> : null}
      {rollout.skipped > 0 ? <Badge tone="warning">{t("aiPage.rollout.skipped", { count: rollout.skipped })}</Badge> : null}
      {rollout.haltReason ? (
        <Badge tone="danger" data-halt-reason={rollout.haltReason}>
          {t("aiPage.rollout.halted", { reason: label(`aiPage.rollout.reason.${rollout.haltReason}`, rollout.haltReason) })}
        </Badge>
      ) : null}
    </div>
  );
}

export function AiLiveActionPanel({
  action,
  canCancel,
  canReviewOwn = false,
  onCancel,
  onRollback,
  rollbackState = "idle",
  compact = false,
}: {
  action: TrackedAction;
  /** The account may stop (or withdraw) the command; the server decides in the end. */
  canCancel: boolean;
  canReviewOwn?: boolean;
  onCancel: (actionId: string) => void;
  /** Propose a restore of a completed config change (omitted where the page offers none). */
  onRollback?: (actionId: string, options?: { force?: boolean }) => void;
  rollbackState?: RollbackState;
  /** Inside the streaming timeline: no command line, smaller output boxes. */
  compact?: boolean;
}) {
  const { t } = useI18n();
  const label = useLabel();
  const command = action.live?.command ?? null;
  const requestId = action.commandRequestId ?? command?.id ?? null;
  const decisionSource = command?.decisionSource ?? action.live?.action.decisionSource ?? null;
  const cancelBusy = action.cancel === "pending";
  const cancelRequested = action.cancel === "requested" || command?.status === "CANCELLING";

  if (action.phase === "review") {
    // Reuse the Requests decision form and its server-side authorization. Only show it for
    // a live, fully disclosed command; a config preview or a stale receipt is insufficient.
    const review = canReviewOwn && command?.id === requestId && command?.status === "PENDING_APPROVAL" &&
      command.origin === "AI_CHAT" && !command.commandHidden && command.command && command.targets.length > 0 ? command : null;
    return (
      <div
        role="status"
        data-live-action="review"
        className="mt-1.5 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-bg)] p-2.5 text-xs"
      >
        <div className="flex items-center gap-1.5 font-medium text-[var(--accent)]">
          <Clock size={13} aria-hidden />
          {t(review ? "aiPage.live.inlineReviewTitle" : "aiPage.live.reviewTitle")}
        </div>
        {review ? <>
          <pre className="mt-2 whitespace-pre-wrap break-all">{review.command}</pre>
          <p className="mt-1">{review.targets.map(target => target.serverName ?? target.serverId).join(t("common.listSeparator"))}</p>
          <Suspense fallback={null}><InlineReview key={review.id} commandRequestId={review.id} requiresCriticalAck={review.riskLevel === "critical" || action.live?.action.effectiveRisk === "critical"} /></Suspense>
        </> : <p className="mt-1 text-[var(--text-secondary)]">{t("aiPage.live.reviewBody")}</p>}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {requestId ? (
            <ButtonLink href={commandRequestHref(requestId)} size="xs" variant="secondary">
              {t("aiPage.live.openRequest")}
            </ButtonLink>
          ) : null}
          {canCancel && requestId ? (
            <ActionButton size="xs" variant="danger" loading={cancelBusy} disabled={cancelRequested} onClick={() => onCancel(action.actionId)}>
              {t("aiPage.live.withdraw")}
            </ActionButton>
          ) : null}
        </div>
      </div>
    );
  }

  const running = action.phase === "running";
  const status = action.status;
  const failed = status === "FAILED" || status === "REJECTED";
  const statusLabel = running ? t("aiPage.live.status.running") : label(`aiPage.live.status.${status ?? ""}`, status ?? "");
  const targets = command?.targets ?? [];
  const rollout = command?.rollout ?? null;
  const liveAction = action.live?.action;
  const rollbackable = Boolean(onRollback) && !running && status === "COMPLETED" && canRollbackConfig({
    actionType: liveAction?.actionType,
    status: liveAction?.status ?? status,
    result: liveAction?.result ?? null,
  });

  return (
    <section
      aria-label={t("aiPage.live.ariaLabel")}
      data-live-action={running ? "running" : status ?? "settled"}
      className={cn(
        "mt-1.5 rounded-lg border p-2.5 text-xs",
        running
          ? "border-[var(--accent-border)] bg-[color-mix(in_srgb,var(--accent-bg)_60%,var(--surface))]"
          : failed
            ? "border-[var(--danger-border)] bg-[var(--danger-bg)]"
            : status === "COMPLETED"
              ? "border-[var(--success-border)] bg-[color-mix(in_srgb,var(--success-bg)_60%,var(--surface))]"
              : "border-[var(--border)] bg-[var(--surface-subtle)]",
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span role="status" className={cn("inline-flex items-center gap-1.5 font-medium", running ? "text-[var(--accent)]" : failed ? "text-[var(--danger)]" : status === "COMPLETED" ? "text-[var(--success)]" : "text-[var(--text-secondary)]")}>
          {running ? <Loader2 size={13} aria-hidden className="animate-spin" /> : failed || status === "CANCELLED" ? <X size={13} aria-hidden /> : <Check size={13} aria-hidden />}
          {statusLabel}
        </span>
        {decisionSource ? (
          <Badge tone="neutral">{label(`requestsPage.decisionSource.${decisionSource}`, decisionSource)}</Badge>
        ) : null}
        <span className="ml-auto flex flex-wrap items-center gap-2">
          {running && canCancel && requestId ? (
            <ActionButton size="xs" variant="danger" loading={cancelBusy} disabled={cancelRequested} onClick={() => onCancel(action.actionId)}>
              {cancelRequested ? t("aiPage.live.cancelling") : t("aiPage.live.cancel")}
            </ActionButton>
          ) : null}
          {requestId && !compact ? (
            <ButtonLink href={commandRequestHref(requestId)} size="xs" variant="ghost">
              {t("aiPage.live.openRequest")}
            </ButtonLink>
          ) : null}
        </span>
      </div>
      {!compact && command?.command ? (
        command.commandHidden ? (
          <p className="mt-2 break-all font-mono text-[11px] text-[var(--text-secondary)]">{t("aiPage.live.configTarget", { path: command.command })}</p>
        ) : (
          <pre data-inset="" className="mt-2 max-h-24 overflow-auto whitespace-pre-wrap break-all p-2 font-mono text-[11px] text-[var(--text-primary)]">{command.command}</pre>
        )
      ) : null}
      {rollout ? <AiRolloutSummary rollout={rollout} /> : null}
      {rollbackable && onRollback ? (
        <div className="mt-2">
          <AiConfigRollbackButton actionId={action.actionId} state={rollbackState} onRollback={onRollback} />
        </div>
      ) : null}
      {cancelRequested && running ? <p className="mt-1.5 text-[var(--warning)]">{t("aiPage.live.cancelRequested")}</p> : null}
      {action.pollFailed && running ? <p className="mt-1.5 text-[var(--warning)]">{t("aiPage.live.pollFailed")}</p> : null}
      {targets.length > 0 ? (
        <ul className="mt-2 space-y-2">
          {targets.map((target) => {
            const stdout = tail(target.stdout);
            const stderr = tail(target.stderr);
            return (
              <li key={target.id} data-live-target={target.status}>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[var(--text-secondary)]">
                  {rollout ? <span className="font-mono text-[var(--text-muted)]">#{(target.dispatchOrder ?? 0) + 1}</span> : null}
                  <span className="font-medium text-[var(--text-primary)]">{target.serverName ?? target.serverId}</span>
                  {rollout?.canaryFirst && (target.dispatchOrder ?? 0) === 0 ? <Badge tone="accent">{t("aiPage.multiTarget.canary")}</Badge> : null}
                  <span>{getDomainStatusLabel((key) => t(key), target.status)}</span>
                  {target.skipReason ? (
                    <Badge tone="warning" data-skip-reason={target.skipReason}>
                      {t("aiPage.rollout.skippedBecause", { reason: label(`aiPage.rollout.reason.${target.skipReason}`, target.skipReason) })}
                    </Badge>
                  ) : null}
                  {typeof target.exitCode === "number" ? <span className="font-mono">{t("aiPage.live.exitCode", { code: target.exitCode })}</span> : null}
                  {target.outcomeUnknown ? <Badge tone="warning">{t("aiPage.live.outcomeUnknown")}</Badge> : null}
                </div>
                {stdout || stderr ? (
                  <div className="mt-1 space-y-1">
                    {stdout ? (
                      <div>
                        <p className="text-[11px] font-medium text-[var(--text-muted)]">{t("aiPage.live.stdout")}</p>
                        <pre data-inset="" className={cn("overflow-auto whitespace-pre-wrap break-all p-2 font-mono text-[11px] text-[var(--text-primary)]", compact ? "max-h-28" : "max-h-48")}>{stdout}</pre>
                      </div>
                    ) : null}
                    {stderr ? (
                      <div>
                        <p className="text-[11px] font-medium text-[var(--text-muted)]">{t("aiPage.live.stderr")}</p>
                        <pre data-inset="" className={cn("overflow-auto whitespace-pre-wrap break-all p-2 font-mono text-[11px] text-[var(--danger)]", compact ? "max-h-24" : "max-h-32")}>{stderr}</pre>
                      </div>
                    ) : null}
                  </div>
                ) : running ? (
                  <p className="mt-1 text-[var(--text-muted)]">{t("aiPage.live.noOutput")}</p>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : running ? (
        <p className="mt-1.5 text-[var(--text-muted)]">{t("aiPage.live.noOutput")}</p>
      ) : null}
    </section>
  );
}
