"use client";

/**
 * One AI proposal waiting for the requester's decision, inline in the conversation that made it.
 *
 * It shows what will run and where (the command, the target server by name), the risk the server assigned
 * and why, and for `execute_command` lets the requester edit the command before confirming (or reset it).
 * A critical / denylisted command needs an explicit "I understand" before Confirm is enabled. The confirm
 * button says what happens: run now (live output follows here), or file a request for another reviewer.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { ActionButton } from "@/components/action-button";
import { AlertTriangle, Pencil, RotateCcw } from "@/components/icons";
import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui-primitives";
import { inlineCommandDecision } from "@/lib/command/inline-approval";
import { classifyCommandRisk, maxRiskLevel, type CommandRiskLevel } from "@/lib/command/risk-classifier";
import { riskReasonKey } from "@/lib/command/risk-level";
import { riskTone } from "@/lib/command/status-tone";
import { HOSTED_APPROVAL_MAX_AGE_MS, HOSTED_APPROVAL_MAX_HOURS } from "@/lib/ai/approval-age";
import { formatDateTime } from "@/lib/datetime/format";
import { labelOr } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

import { type AiCapabilities, approvalRiskDisplay, DEFAULT_AI_CAPABILITIES, isCommandActionType } from "./ai-automation-mode";
import { AiConfigDiff } from "./ai-config-diff";
import { approvalDetails, automationSummary, configPreviewOf, isCriticalApproval, multiTargetSummary, type MultiTargetSummary } from "./ai-hosted-action-utils";
import { scrollIntoContainer } from "./ai-scroll";
import type { ToolApprovalNeeded } from "./ai-types";
import type { ApprovalDecisionOptions } from "./hooks/use-ai-chat-stream";

const CONFIRM_ONLY_ACTIONS = new Set(["manage_cron", "run_playbook", "create_automation_task"]);

function useProposalAge(createdAt: string | undefined, locale: string) {
  const [now, setNow] = useState(Date.now);
  const time = Date.parse(createdAt ?? "");
  const age = Math.max(0, now - time);
  const stale = age > HOSTED_APPROVAL_MAX_AGE_MS;
  useEffect(() => {
    if (!Number.isFinite(time)) return;
    const remaining = time + HOSTED_APPROVAL_MAX_AGE_MS - now;
    const delay = remaining >= 0 ? Math.min(60_000, remaining + 1) : 60_000;
    const timer = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [time, now]);
  if (!Number.isFinite(time)) return { stale: false, elapsed: null };
  const minutes = Math.floor(age / 60_000);
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  if (minutes < 1) return { stale, elapsed: relative.format(0, "second") };
  if (minutes < 60) return { stale, elapsed: relative.format(-minutes, "minute") };
  if (minutes < 1440) return { stale, elapsed: relative.format(-Math.floor(minutes / 60), "hour") };
  return { stale, elapsed: relative.format(-Math.floor(minutes / 1440), "day") };
}

/** `labelOr` in the page's language. */
export function useLabel() {
  const { t } = useI18n();
  return useCallback((key: string, fallback: string) => labelOr(t, key, fallback), [t]);
}

/** The ordered targets of a multi-server command and how it rolls out (canary first, then N at a time). */
export function AiMultiTargetPlan({ summary }: { summary: MultiTargetSummary }) {
  const { t } = useI18n();
  return (
    <div data-multi-target={summary.targets.length} className="mt-2 space-y-1 text-xs text-[var(--text-secondary)]">
      <p className="text-[var(--text-muted)]">{t("aiPage.multiTarget.title", { count: summary.targets.length })}</p>
      <ol className="list-decimal space-y-0.5 pl-5">
        {summary.targets.map((target, index) => (
          <li key={target.id} data-target-order={index}>
            <span className="text-[var(--text-primary)]">{target.name}</span>
            {target.host ? <span className="text-[var(--text-muted)]"> ({target.host})</span> : null}
            {index === 0 && summary.canaryFirst ? <Badge tone="accent" className="ml-1.5">{t("aiPage.multiTarget.canary")}</Badge> : null}
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap gap-1.5">
        <Badge tone={summary.canaryFirst ? "success" : "warning"}>
          {t(summary.canaryFirst ? "aiPage.multiTarget.canaryOn" : "aiPage.multiTarget.canaryOff")}
        </Badge>
        <Badge tone={summary.stopOnFailure ? "success" : "warning"}>
          {t(summary.stopOnFailure ? "aiPage.multiTarget.stopOn" : "aiPage.multiTarget.stopOff")}
        </Badge>
        <Badge tone="neutral">{t("aiPage.multiTarget.concurrency", { count: summary.maxConcurrency })}</Badge>
      </div>
    </div>
  );
}

function useCommandDraft(approval: ToolApprovalNeeded, stale: boolean) {
  const editId = useId();
  const originalCommand = typeof approval.params.command === "string" ? approval.params.command : "";
  const editable = !stale && approval.actionType === "execute_command" && originalCommand !== "";
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(originalCommand);
  const [acknowledged, setAcknowledged] = useState(false);
  const edited = editable && draft !== originalCommand;
  const emptyDraft = editable && editing && draft.trim() === "";
  return {
    editId, originalCommand, editable, editing, setEditing, draft, setDraft, edited, emptyDraft,
    acknowledged, setAcknowledged,
  };
}

function AutomationDetails({ approval }: { approval: ToolApprovalNeeded }) {
  const { t, locale } = useI18n();
  const summary = automationSummary(approval.params, t, (value) => formatDateTime(value, locale));
  return (
    <div className="mt-2 space-y-2 text-xs text-[var(--text-secondary)]">
      <dl className="space-y-1">
        <div><dt className="inline text-[var(--text-muted)]">{t("aiPage.automationExecution")}{t("common.colon")}</dt><dd className="inline text-[var(--text-primary)]">{summary.execution}</dd></div>
        <div><dt className="inline text-[var(--text-muted)]">{t("aiPage.automationTargets")}{t("common.colon")}</dt><dd className="inline break-words text-[var(--text-primary)]">{summary.targets}</dd></div>
        <div><dt className="inline text-[var(--text-muted)]">{t("aiPage.automationApproval")}{t("common.colon")}</dt><dd className="inline text-[var(--text-primary)]">{summary.approval}</dd></div>
        {typeof approval.params.templateName === "string" && <div><dt className="inline text-[var(--text-muted)]">{t("aiPage.automationTemplate")}{t("common.colon")}</dt><dd className="inline text-[var(--text-primary)]">{approval.params.templateName}</dd></div>}
      </dl>
      {typeof approval.params.plan === "string" && <p className="whitespace-pre-wrap break-words leading-5">{approval.params.plan}</p>}
      {typeof approval.params.command === "string" && <pre data-inset="" className="max-h-40 overflow-auto whitespace-pre-wrap break-all p-2 font-mono text-xs text-[var(--text-primary)]">{approval.params.command}</pre>}
      {(typeof approval.params.verificationCommand === "string" || typeof approval.params.rollbackCommand === "string") && <div className="space-y-1 font-mono text-xs">{typeof approval.params.verificationCommand === "string" && <p>{t("aiPage.automationVerify")}{t("common.colon")}{approval.params.verificationCommand}</p>}{typeof approval.params.rollbackCommand === "string" && <p>{t("aiPage.automationRollback")}{t("common.colon")}{approval.params.rollbackCommand}</p>}</div>}
    </div>
  );
}

function ApprovalDetails({ approval, busy, command, multi }: {
  approval: ToolApprovalNeeded;
  busy: boolean;
  command: ReturnType<typeof useCommandDraft>;
  multi: ReturnType<typeof multiTargetSummary> | null;
}) {
  const { t } = useI18n();
  const {
    editId, originalCommand, editable, editing, setEditing, draft, setDraft, edited, emptyDraft, setAcknowledged,
  } = command;
  const isAutomation = approval.actionType === "create_automation_task";
  const reviewSteps = approval.actionType === "run_playbook" && Array.isArray(approval.params.reviewSteps)
    ? approval.params.reviewSteps.filter((step): step is Record<string, unknown> => step && typeof step === "object") : [];
  const configPreview = approval.actionType === "modify_config" ? configPreviewOf(approval.params) : null;
  const forcedRollback = approval.actionType === "rollback_config" && approval.params.force === true;

  return (
    <>
      {!isAutomation ? (
        <dl className="mt-2 space-y-1 text-xs text-[var(--text-secondary)]">
          {approvalDetails(approval.actionType, approval.params, t("common.listSeparator")).map((row) => {
            const isCommand = editable && row.labelKey === "aiPage.approvalCommand";
            return (
              <div key={row.labelKey}>
                <dt className="inline text-[var(--text-muted)]">{t(row.labelKey)}{t("common.colon")}</dt>
                {isCommand ? (
                  <dd>
                    {editing ? (
                      <textarea
                        id={editId}
                        value={draft}
                        maxLength={10000}
                        onChange={(event) => {
                          setDraft(event.target.value);
                          setAcknowledged(false);
                        }}
                        aria-label={t("aiPage.approvalCard.editAria")}
                        aria-invalid={emptyDraft || undefined}
                        rows={Math.min(8, Math.max(2, draft.split("\n").length))}
                        spellCheck={false}
                        className={cn(UI_INPUT, "mt-1 w-full resize-y font-mono text-xs")}
                      />
                    ) : (
                      <pre data-inset="" className="max-h-40 overflow-auto whitespace-pre-wrap break-all p-2 font-mono text-xs text-[var(--text-primary)]">{edited ? draft : row.value}</pre>
                    )}
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      {!editing ? (
                        <ActionButton size="xs" variant="ghost" icon={<Pencil size={12} aria-hidden />} disabled={busy} onClick={() => setEditing(true)}>
                          {t("aiPage.approvalCard.edit")}
                        </ActionButton>
                      ) : null}
                      {edited || editing ? (
                        <ActionButton
                          size="xs"
                          variant="ghost"
                          icon={<RotateCcw size={12} aria-hidden />}
                          disabled={busy || (!edited && !editing)}
                          onClick={() => {
                            setDraft(originalCommand);
                            setAcknowledged(false);
                            setEditing(false);
                          }}
                        >
                          {t("aiPage.approvalCard.reset")}
                        </ActionButton>
                      ) : null}
                      {edited ? <Badge tone="accent">{t("aiPage.approvalCard.edited")}</Badge> : null}
                    </div>
                    {emptyDraft ? <p className="mt-1 text-[var(--danger)]">{t("aiPage.approvalCard.emptyCommand")}</p> : null}
                    {edited ? <p className="mt-1 text-[var(--text-muted)]">{t("aiPage.approvalCard.editedNote")}</p> : null}
                  </dd>
                ) : row.block ? (
                  <dd>
                    <pre data-inset="" className="max-h-40 overflow-auto whitespace-pre-wrap break-all p-2 font-mono text-xs text-[var(--text-primary)]">{row.value}</pre>
                  </dd>
                ) : (
                  <dd className="inline break-all text-[var(--text-primary)]">{row.value}</dd>
                )}
              </div>
            );
          })}
        </dl>
      ) : (
        <AutomationDetails approval={approval} />
      )}
      {reviewSteps.length > 0 && <section className="mt-2 space-y-1 text-xs" aria-label={t("playbooksPage.createForm.stepsTitle")}>
        <p>{t("aiPage.approvalCard.chainRetries", { count: Number(approval.params.reviewChainRetry) || 0 })}</p>
        <ol className="list-decimal space-y-2 pl-5">{reviewSteps.map((step, index) => <li key={String(step.id ?? index)}>
          <strong>{t(`playbooksPage.stepType.${step.type}`)} · {String(step.name ?? "")}</strong>
          <p>{t("aiPage.approvalCard.stepBudget", { retries: Number(step.retry), seconds: Number(step.timeoutSec) })}</p>
          {typeof step.command === "string" && <><p>{t("aiPage.automationTargets")}{t("common.colon")}{Array.isArray(step.serverIds) && step.serverIds.join(t("common.listSeparator"))}</p>
            <pre data-inset="" className="overflow-auto whitespace-pre-wrap break-all p-2 font-mono">{String(step.command ?? "")}</pre></>}
          {typeof step.recipient === "string" && <><p>{t("aiPage.approvalCard.recipient", { id: step.recipient })}</p>
            <p className="whitespace-pre-wrap break-words">{String(step.subject)}<br />{String(step.body)}</p></>}
          {typeof step.host === "string" && <><p>{String(step.method)} {step.host}</p>
            {step.hasHeaders === true && <p>{t("aiPage.approvalCard.webhookHeaders")}</p>}{step.hasBody === true && <p>{t("aiPage.approvalCard.webhookBody")}</p>}</>}
        </li>)}</ol>
      </section>}
      {configPreview ? <AiConfigDiff preview={configPreview} /> : null}
      {multi && multi.targets.length > 1 ? <AiMultiTargetPlan summary={multi} /> : null}
      {approval.actionType === "rollback_config" ? (
        <p data-rollback-mode={forcedRollback ? "force" : "cas"} className="mt-2 text-xs text-[var(--text-muted)]">
          {t(forcedRollback ? "aiPage.rollback.cardForced" : "aiPage.rollback.cardCas")}
        </p>
      ) : null}
    </>
  );
}

export function AiToolApprovalCard({
  approval,
  busy,
  capabilities = DEFAULT_AI_CAPABILITIES,
  highlighted = false,
  sheet = false,
  onDecide,
}: {
  approval: ToolApprovalNeeded;
  busy: boolean;
  capabilities?: AiCapabilities;
  /** Deep-linked (`/ai?c=…&action=<id>`): scrolled into view and outlined. */
  highlighted?: boolean;
  sheet?: boolean;
  onDecide: (approval: ToolApprovalNeeded, action: "confirm" | "reject" | "recheck", options?: ApprovalDecisionOptions) => void;
}) {
  const { t, locale } = useI18n();
  const label = useLabel();
  const { stale: expired, elapsed } = useProposalAge(approval.createdAt, locale);
  // Expired, or what was reviewed can no longer be checked: either way it is checked again, never confirmed.
  const stale = expired || approval.unconfirmable === true;
  const cardRef = useRef<HTMLDivElement | null>(null);
  const ackId = useId();
  const command = useCommandDraft(approval, stale);
  const { draft, edited, emptyDraft, acknowledged, setAcknowledged } = command;

  useEffect(() => {
    // Within the approvals tray only: scrollIntoView moved the page as well.
    if (highlighted && !sheet) scrollIntoContainer(cardRef.current);
  }, [highlighted, sheet]);

  const draftAssessment = edited && draft.trim() !== "" ? classifyCommandRisk(
    draft, typeof approval.params.commandOperatingSystem === "string" ? approval.params.commandOperatingSystem : undefined,
  ) : null;
  const baseRisk = approval.effectiveRisk.toLowerCase() as CommandRiskLevel;
  const risk = draftAssessment
    ? maxRiskLevel((approval.riskLevel || "low") as CommandRiskLevel, draftAssessment.level)
    : baseRisk;
  const effectiveDenylisted = draftAssessment ? draftAssessment.denylisted : Boolean(approval.denylisted);
  const critical = effectiveDenylisted || risk === "critical" || (!edited && isCriticalApproval(approval));
  const confirmOnly = CONFIRM_ONLY_ACTIONS.has(approval.actionType);
  const streamedDecision = edited ? undefined : approval.willExecuteInline;
  const runsInline = isCommandActionType(approval.actionType) &&
    (streamedDecision ?? Boolean(inlineCommandDecision(capabilities, risk, effectiveDenylisted)));
  const confirmLabel = confirmOnly
    ? t("aiPage.confirmAction")
    : runsInline
      ? t("aiPage.approvalCard.confirmRun")
      : t("aiPage.approve");
  const confirmDisabled = busy || emptyDraft || (critical && !acknowledged);
  // The platform builds every other action's command itself (a restart and a look at the result): that it is more than
  // one command is no reason a person can weigh, and the command is not on the card.
  const reasons = (draftAssessment ? draftAssessment.reasons : (approval.riskReasons ?? []))
    .filter((reason) => approval.actionType === "execute_command" || reason !== "medium.command_chaining");
  const display = approvalRiskDisplay(approval, draftAssessment);
  const isAutomation = approval.actionType === "create_automation_task";
  const multi = approval.actionType === "execute_command" ? multiTargetSummary(approval.params) : null;

  const confirm = () => {
    const options: ApprovalDecisionOptions = {};
    if (edited) options.editedCommand = draft;
    if (critical && acknowledged) options.acknowledgeCritical = true;
    onDecide(approval, "confirm", Object.keys(options).length > 0 ? options : undefined);
  };

  return (
    <div
      ref={cardRef}
      data-approval-card={approval.actionId}
      data-highlighted={highlighted ? "" : undefined}
      className={cn(
        "flex flex-col",
        sheet ? "h-full min-h-0" : "gap-2 rounded-lg bg-[var(--input-bg)] p-2.5",
        !isAutomation && "sm:flex-row sm:items-start sm:justify-between",
        highlighted && !sheet && "ring-2 ring-[var(--accent)]",
      )}
    >
      <div className={cn("min-w-0 flex-1 [overflow-wrap:anywhere]", sheet && "min-h-0 overflow-y-auto overscroll-contain p-4")}>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-sm font-medium text-[var(--text-primary)]">
            {label(`aiPage.actionType.${approval.actionType}`, approval.actionName)}
          </span>
          <StatusBadge tone={riskTone(display.risk)} data-risk={display.risk}>
            {t("aiPage.approvalCard.riskBadge", { risk: label(`aiPage.risk.${display.risk}`, display.risk) })}
          </StatusBadge>
          {effectiveDenylisted ? (
            <Badge tone="danger">
              <AlertTriangle size={11} aria-hidden />
              {t("aiPage.approvalCard.denylisted")}
            </Badge>
          ) : null}
        </div>
        {elapsed && (
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            <time dateTime={approval.createdAt}>{t("aiPage.approvalCard.proposed", {
              when: formatDateTime(approval.createdAt, locale), elapsed,
            })}</time>
          </p>
        )}
        {stale && (
          <p className="mt-2 text-xs font-medium text-[var(--warning)]">
            {approval.unconfirmable ? t("aiPage.approvalCard.unverifiable") : t("aiPage.approvalCard.expired", { hours: HOSTED_APPROVAL_MAX_HOURS })}
          </p>
        )}
        <div className="mt-1 whitespace-normal text-xs leading-5 text-[var(--text-secondary)]">
          {multi && multi.targets.length > 1 ? (
            t("aiPage.multiTarget.serverLine", { count: multi.targets.length, names: multi.targets.slice(0, 3).map((target) => target.name).join(t("common.listSeparator")) })
          ) : approval.server ? (
            t("aiPage.serverNamed", { name: approval.server.name, host: approval.server.host })
          ) : typeof approval.params.serverId === "string" ? (
            t("aiPage.serverLabel", { id: approval.params.serverId })
          ) : null}
        </div>
        {approval.autoDeclineReason ? (
          // Auto / Full auto was on and still asks: one line says why (the policy, the risk, the pins, ...).
          <p data-auto-decline={approval.autoDeclineReason} className="mt-1.5 text-xs text-[var(--warning)]">
            {label(`aiPage.autoDecline.${approval.autoDeclineReason}`, t("aiPage.autoDecline.fallback"))}
          </p>
        ) : null}
        {reasons.length > 0 ? (
          <div className="mt-1.5 text-xs">
            <p className="text-[var(--text-muted)]">{t("aiPage.approvalCard.reasonsTitle")}</p>
            <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-[var(--text-secondary)]">
              {reasons.map((reason) => (
                <li key={reason} data-risk-reason={reason}>{label(riskReasonKey(reason), reason)}</li>
              ))}
            </ul>
          </div>
        ) : null}

        {display.floor && (
          <p className="mt-1 text-xs text-[var(--text-secondary)]">
            {t(display.floor.note, { risk: label(`aiPage.risk.${display.floor.level}`, display.floor.level), own: label(`aiPage.risk.${display.risk}`, display.risk) })}
          </p>
        )}
        <ApprovalDetails approval={approval} busy={busy} command={command} multi={multi} />

        {critical && !stale ? (
          <label htmlFor={ackId} className="mt-2 flex cursor-pointer items-start gap-2 rounded-md border border-[var(--danger-border)] bg-[var(--danger-bg)] p-2 text-xs text-[var(--danger)]">
            <input
              id={ackId}
              type="checkbox"
              checked={acknowledged}
              disabled={busy}
              onChange={(event) => setAcknowledged(event.target.checked)}
              className="mt-0.5 shrink-0"
            />
            <span>{t("aiPage.approvalCard.ackCritical")}</span>
          </label>
        ) : null}
        {!stale && isCommandActionType(approval.actionType) ? (
          <p className="mt-1.5 text-[11px] text-[var(--text-muted)]">
            {t(runsInline ? "aiPage.approvalCard.inlineHint" : "aiPage.approvalCard.reviewHint")}
          </p>
        ) : null}
      </div>
      <div className={cn("flex w-full shrink-0 gap-2 sm:ml-3 sm:w-auto",
        sheet && "border-t border-[var(--border)] px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]")}>
        <ActionButton
          size="sm"
          variant="danger-solid"
          className="flex-1 sm:flex-none"
          disabled={busy}
          aria-busy={busy ? "true" : undefined}
          onClick={() => onDecide(approval, "reject")}
        >
          {t("aiPage.reject")}
        </ActionButton>
        <ActionButton
          size="sm"
          variant={stale ? "primary" : "success-solid"}
          className="flex-1 sm:flex-none"
          disabled={stale ? busy : confirmDisabled}
          aria-busy={busy ? "true" : undefined}
          aria-describedby={!stale && critical && !acknowledged ? ackId : undefined}
          onClick={stale ? () => onDecide(approval, "recheck") : confirm}
        >
          {stale ? t("aiPage.approvalCard.recheck") : confirmLabel}
        </ActionButton>
      </div>
    </div>
  );
}
