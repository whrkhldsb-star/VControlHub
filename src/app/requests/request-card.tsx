import { CountBadge } from "@/components/page-shell";
import Link from "next/link";
import { riskReasonKey } from "@/lib/command/risk-level";
import { commandFiledThrough, sayFiledThrough } from "@/lib/command/filed-through";
import { commandStatusTone, riskTone } from "@/lib/command/status-tone";
import type { listCommandRequestPage } from "@/lib/command/service";
import { ReviewCommandForm } from "@/components/command/review-command-form";
import { CancelCommandButton } from "./cancel-command-button";
import { AuditChainTrigger } from "./audit-chain-trigger";
import { BatchSelectCheckbox } from "./batch-review-toolbar";
import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui-primitives";
import { labelOr } from "@/lib/i18n/core";
import { t } from "@/lib/i18n/translations";
import { localizeRequestTitle } from "@/lib/i18n/request-title";
import { ExecutionEvidence } from "@/components/execution-evidence";
import { formatDateTime } from "@/lib/datetime/format";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { CommandText } from "@/components/command-text";
import { Disclosure } from "@/components/ui/disclosure";
import { Notice } from "@/components/ui-primitives";
import { CommandOutputButton } from "@/components/command/command-output-button";
import type { Locale } from "@/lib/i18n/translations";
import { getRequestStatusLabel, InfoSection, OriginBadge } from "./request-badges";

export type CommandRequestRow = Awaited<ReturnType<typeof listCommandRequestPage>>["requests"][number];

export const ACTIVE_REQUEST_STATUSES = new Set(["PENDING_APPROVAL", "APPROVED", "RUNNING", "CANCELLING"]);

/** What the viewer of the requests page may see and do on a card. */
export type RequestCardViewer = {
  locale: Locale;
  userId: string;
  canApprove: boolean;
  canManagePolicy: boolean;
  canReadServers: boolean;
  canCreateCommands: boolean;
  canReadAudit: boolean;
  /** The request a link pointed at: its card is outlined. */
  requestedId?: string;
  mayCancel: (request: CommandRequestRow) => boolean;
  awaitsThisReviewer: (request: CommandRequestRow) => boolean;
};

/** Where the command runs, one line a server. While a request waits, every server only waits as well: that is not said again. */
function RequestTargets({ request, locale }: { request: CommandRequestRow; locale: Locale }) {
  const waits = request.status === "PENDING_APPROVAL";
  return (
    <section className="mt-4">
      <h4 className="ui-title-caption">{t("requestsPage.card.targetNodesTitle", locale)}{request.targetCount > 1 ? <> <CountBadge>{request.targetCount}</CountBadge></> : null}</h4>
      {request.targets.length === 0 ? <p className="mt-1.5 text-xs text-[var(--text-muted)]">{t("requestsPage.card.noTargets", locale)}</p> : (
        <ul data-inset="" className="mt-1.5 divide-y divide-[var(--border-subtle)]">
          {request.targets.map((target, index) => (
            <li key={target.id} className="px-3 py-2">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
                <div className="min-w-0 text-sm font-medium text-[var(--text-primary)]">
                  {target.server?.name ?? t("requestsPage.card.targetNumber", locale, { number: index + 1 })}
                  {target.server ? <span className="block break-all font-mono text-xs font-normal text-[var(--text-muted)] sm:ml-2 sm:inline">{`${target.server.host}:${target.server.port}`}</span> : null}
                  {request.canaryFirst && target.dispatchOrder === 0 && <Badge tone="accent" className="ml-2">{t("requestsPage.rollout.canary", locale)}</Badge>}
                </div>
                {waits ? null : (
                  <span className="text-xs text-[var(--text-secondary)]">
                    {target.status === "CANCELLED" && target.skipReason
                      ? t("requestsPage.rollout.skipped", locale, { reason: t(`requestsPage.halt.${target.skipReason}`, locale) })
                      : getDomainStatusLabel((key) => t(key, locale), target.status)}
                    {target.status === "COMPLETED" && !target.outcomeUnknown && target.finishedAt ? <> · {formatDateTime(target.finishedAt, locale)}</> : null}
                  </span>
                )}
              </div>
              {target.executionChannel || target.outcomeUnknown
                ? <ExecutionEvidence target={target} translate={key => t(key === "serverOverviewDetails.unknownResult" ? "requestsPage.rollout.unknown" : key, locale)} />
                : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** One command request on the requests page: what it runs and where, its approval, its output and what can be done. */
export function RequestCard({ request, viewer }: { request: CommandRequestRow; viewer: RequestCardViewer }) {
  const { locale, userId, canApprove, canManagePolicy, canReadServers, canCreateCommands, canReadAudit, requestedId, mayCancel, awaitsThisReviewer } = viewer;
  const translated = (key: string, fallback: string) => labelOr((name) => t(name, locale), key, fallback);
    const isActionable = ACTIVE_REQUEST_STATUSES.has(request.status);
    const source = request.origin;
    const title = localizeRequestTitle(request.title, (key, vars) => t(key, locale, vars));
    const filedThrough = sayFiledThrough(commandFiledThrough(request, "full"), (key, values) => t(key, locale, values));
    const riskReasons = Array.isArray(request.riskReasons) ? request.riskReasons : [];
    return (
                <article id={`command-${request.id}`} key={request.id} data-id={request.id} data-origin={source} data-card className={`p-4 max-sm:!rounded-none max-sm:!border-x-0 max-sm:!border-t-0 max-sm:!shadow-none sm:p-5 transition-colors duration-150 hover:bg-[var(--surface-elevated)] ${isActionable ? "" : "bg-[var(--surface-subtle)]"} ${request.id === requestedId ? "ring-2 ring-[var(--accent)]" : ""}`}>
                <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <BatchSelectCheckbox id={request.id} />
                      <h3 className="ui-title-section">{title}</h3>
                      <StatusBadge tone={commandStatusTone(request.status)}>{getRequestStatusLabel(request.status, locale)}</StatusBadge>
                      <OriginBadge origin={source} label={translated(`requestsPage.origin.${source}`, source)} />
                      {request.canaryFirst && <Badge>{t("commandsPage.canaryFirst", locale)}</Badge>}
                      {request.targetCount > 1 && <Badge>{t("requestsPage.rollout.concurrency", locale, { count: request.maxConcurrency })}</Badge>}
                      {request.stopOnFailure && <Badge>{t("commandsPage.stopOnFailure", locale)}</Badge>}
                      {request.policyEvidence?.overridden && <Badge tone="accent">{t("commandsPage.policyOverride", locale)}</Badge>}
                      {request.riskLevel ? (
                        <StatusBadge tone={riskTone(request.riskLevel)} data-risk={request.riskLevel}>
                          {t("requestsPage.card.risk", locale, { risk: translated(`requestsPage.risk.${request.riskLevel}`, request.riskLevel) })}
                        </StatusBadge>
                      ) : null}
                    </div>
                    {/* Reviewers read every command; a submitter reads their own, which they could not see before. */}
                    {request.haltReason && <Notice tone="warning" title={t("requestsPage.rollout.halted", locale)}>
                      {t(`requestsPage.halt.${request.haltReason}`, locale)}{request.haltedAt && <> · {formatDateTime(request.haltedAt, locale)}</>}
                    </Notice>}
                    {canApprove || request.requester.id === userId ? (
                      request.configChangePreview ? (
                        <div data-inset="" className="mt-2.5 space-y-2 px-3 py-2.5 text-xs">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-[var(--text-primary)]">
                              {t(
                                request.configChangePreview.actionType === "rollback_config"
                                  ? "requestsPage.configChange.rollbackTitle"
                                  : "requestsPage.configChange.modifyTitle",
                                locale,
                              )}
                            </span>
                            <code className="font-mono text-[var(--text-primary)]">{request.configChangePreview.path}</code>
                            {request.configChangePreview.protected ? (
                              <Badge tone="danger">{t("requestsPage.configChange.protectedBadge", locale)}</Badge>
                            ) : null}
                            {request.configChangePreview.backupId ? (
                              <Badge>{t("requestsPage.configChange.backupId", locale, { id: request.configChangePreview.backupId })}</Badge>
                            ) : null}
                          </div>
                          {request.configChangePreview.protected ? (
                            <Notice tone="warning" compact>
                              {t("requestsPage.configChange.protectedNotice", locale)}
                            </Notice>
                          ) : request.configChangePreview.diff ? (
                            <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-[var(--radius-sm)] bg-[var(--surface-subtle)] p-2.5 font-mono text-[11px] text-[var(--text-primary)]">
                              {request.configChangePreview.diff}
                            </pre>
                          ) : (
                            <p className="text-[var(--text-muted)]">
                              {t("requestsPage.configChange.noDiffNotice", locale)}
                            </p>
                          )}
                          <Disclosure variant="inset" title={t("requestsPage.configChange.rawCommandToggle", locale)}>
                            <p className="break-all font-mono text-[11px] text-[var(--text-muted)]">{request.command}</p>
                          </Disclosure>
                        </div>
                      ) : (
                        <CommandText command={request.command} className="mt-2.5" />
                      )
                    ) : (
                      <p data-inset="" className="mt-2.5 px-3 py-2 font-mono text-xs text-[var(--text-muted)]">{t("requestsPage.card.approvalOnly", locale)}</p>
                    )}
                    {request.reason && <p className="mt-2 text-sm text-[var(--text-secondary)]">{t("requestsPage.card.reason", locale)}{request.reason}</p>}
                    {request.approvalReason && request.approvalReason !== "unknown" ? (
                      <p className="mt-1 text-xs text-[var(--text-secondary)]" data-approval-reason={request.approvalReason}>
                        {t("requestsPage.card.approvalReason", locale, { reason: t(`requestsPage.approvalReason.${request.approvalReason}`, locale) })}
                        {canManagePolicy && ["policy_always", "risk_high", "denylisted_command"].includes(request.approvalReason) ? (
                          <> <Link href="/settings#approval-overrides" className="font-medium text-[var(--accent)] underline underline-offset-2">{t("requestsPage.card.approvalPolicyLink", locale)}</Link></>
                        ) : null}
                      </p>
                    ) : null}
                    <p className="mt-1 text-xs text-[var(--text-muted)]" data-requester>{t("requestsPage.card.requester", locale)}{request.requester.displayName || request.requester.username}{filedThrough && <> · {filedThrough}</>}</p>
                    {request.decisionSource ? (
                      <p className="mt-1 text-xs text-[var(--text-muted)]" data-decision-source={request.decisionSource}>
                        {t("requestsPage.card.decisionSource", locale, { source: translated(`requestsPage.decisionSource.${request.decisionSource}`, request.decisionSource) })}
                      </p>
                    ) : null}
                    {riskReasons.length > 0 ? (
                      <div className="mt-2 text-xs">
                        <p className="text-[var(--text-muted)]">{t("requestsPage.card.riskReasonsTitle", locale)}</p>
                        <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-[var(--text-secondary)]">
                          {riskReasons.map((reason) => (
                            <li key={reason} data-risk-reason={reason}>{translated(riskReasonKey(reason), reason)}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                </div>

                <RequestTargets request={request} locale={locale} />

                {request.latestApproval || request.executionLogs.length > 0 ? (
                  <div className="mt-3 grid items-start gap-3 lg:grid-cols-2">
                    {request.latestApproval ? (
                      <InfoSection title={t("requestsPage.card.latestApprovalTitle", locale)}>
                        <div id={`review-${request.id}`} className={`scroll-mt-32 text-sm font-medium ${request.latestApproval.approved ? "text-[var(--success)]" : "text-[var(--danger)]"}`}>
                          {t(request.latestApproval.approved ? "requestsPage.status.APPROVED" : "requestsPage.status.REJECTED", locale)}
                        </div>
                        <div className="mt-0.5 text-xs text-[var(--text-muted)]">
                          {request.latestApproval.approver.displayName || request.latestApproval.approver.username}
                        </div>
                        {request.latestApproval.comment && <div className="mt-1.5 text-xs text-[var(--text-secondary)]">{request.latestApproval.comment}</div>}
                      </InfoSection>
                    ) : null}
                    {request.executionLogs.length > 0 ? (
                      <InfoSection title={t("requestsPage.card.executionLogsTitle", locale)}>
                        <ul className="space-y-2 text-xs text-[var(--text-secondary)]">
                          {request.executionLogs.map((log: (typeof request.executionLogs)[number], index: number) => (
                            <li key={log.id ?? `${request.id}-log-${index}`}>
                              {log.summary}
                              {log.createdAt && <div className="mt-0.5 text-[var(--text-muted)]">{formatDateTime(log.createdAt, locale)}</div>}
                            </li>
                          ))}
                        </ul>
                      </InfoSection>
                    ) : null}
                  </div>
                ) : null}

                {/* The command's own output, here: it used to be reachable only from the task centre. */}
                {!request.commandHidden && canReadServers && request.status !== "PENDING_APPROVAL" && request.status !== "REJECTED" ? (
                  <div className="mt-4">
                    <CommandOutputButton commandRequestId={request.id} canCreateCommands={canCreateCommands} canCancel={mayCancel(request)} showApprovalLink={false} />
                  </div>
                ) : null}
                {awaitsThisReviewer(request) && request.requiresCriticalAck ? (
                  <p className="mt-4 text-xs text-[var(--warning)]" data-individual-review={request.riskAckKind ?? ""}>{t("requestsPage.review.individualOnly", locale)}</p>
                ) : null}
                {awaitsThisReviewer(request) ? (
                  <ReviewCommandForm
                    commandRequestId={request.id}
                    requiresCriticalAck={Boolean(request.requiresCriticalAck)}
                    riskAckKind={request.riskAckKind ?? null}
                  />
                ) : canApprove && request.status === "PENDING_APPROVAL" ? (
                  <p className="mt-4 text-xs text-[var(--text-muted)]">{t("requestsPage.review.ownRequest", locale)}</p>
                ) : null}
                {/* Whoever may turn the request down here needs no second button that withdraws it. */}
                {(mayCancel(request) && !awaitsThisReviewer(request)) || canReadAudit ? (
                  <div className="mt-3 flex flex-wrap items-start gap-2">
                    {mayCancel(request) && !awaitsThisReviewer(request) && <CancelCommandButton commandRequestId={request.id} commandTitle={title} waiting={request.status === "PENDING_APPROVAL"} />}
                    {canReadAudit && <AuditChainTrigger commandRequestId={request.id} />}
                  </div>
                ) : null}
                </article>
    );
}
