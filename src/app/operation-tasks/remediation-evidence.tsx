import { ButtonLink } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";
import { alertValueText } from "@/lib/alert/metric-unit";
import { alertOperatorSign } from "@/lib/alert/operator";
import { formatDateTime } from "@/lib/datetime/format";
import { labelOr } from "@/lib/i18n/core";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { useI18n } from "@/lib/i18n/use-locale";
import type { RemediationEvidence } from "@/lib/operation-task/dto";
import { commandRequestHref, playbookHref } from "@/lib/ui/deep-links";

export function RemediationTimeline({ evidence }: { evidence: RemediationEvidence }) {
  const { t, locale } = useI18n();
  const { trigger, verification, commands, completedAt, startedAt } = evidence;
  const name = labelOr(t, `alertRulesPage.createForm.metric.${trigger.metric}`, trigger.metric);
  const reading = (value: number) => alertValueText(trigger.metric, value, t);
  const date = (at: string) => formatDateTime(at, locale);
  const resolution = evidence.resolvedAt
    ? t("remediation.closed", { at: date(evidence.resolvedAt) })
    : t(evidence.incidentStatus === "ACKNOWLEDGED" ? "alertRulesPage.incidents.acked" : "alertRulesPage.incidents.open");
  return (
    <section data-inset className="mb-3 space-y-2 break-words p-3 text-sm">
      <h3 className="ui-title-group">{t("remediation.title", { server: evidence.serverName })}</h3>
      <div className="flex flex-wrap items-center gap-2">
        <ButtonLink variant="ghost" size="xs" href={`/alert-rules?incident=${encodeURIComponent(trigger.incidentId)}`}>
          {evidence.ruleName}
        </ButtonLink>
        <span>{resolution}</span>
      </div>
      <p>{t("remediation.trigger", {
        at: date(trigger.triggeredAt), name, value: reading(trigger.value),
        condition: `${alertOperatorSign(trigger.operator)} ${reading(trigger.threshold)}`,
      })}</p>
      <div className="flex flex-wrap items-center gap-2">
        <ButtonLink variant="ghost" size="xs" href={playbookHref(evidence.playbookId)}>
          {t("remediation.run", { status: labelOr(t, `playbooksPage.status.${evidence.status}`, evidence.status) })}
        </ButtonLink>
        {startedAt && <span>{t("remediation.started", { at: date(startedAt) })}</span>}
        {completedAt && <span>{t("remediation.finished", { at: date(completedAt) })}</span>}
      </div>
      {commands.length > 0 && (
        <ol className="space-y-2">
          {commands.map(({ id, at, status, review, decisionSource }) => (
            <li key={id} className="flex flex-wrap items-center gap-2 text-xs">
              <ButtonLink variant="ghost" size="xs" href={commandRequestHref(id)}>
                {t("remediation.command", { at: date(at), status: getDomainStatusLabel(t, status) })}
              </ButtonLink>
              {review ? (
                <span>{t(review.approved ? "remediation.approved" : "remediation.rejected", { at: date(review.at), by: review.by })}</span>
              ) : decisionSource && <span>{labelOr(t, `requestsPage.decisionSource.${decisionSource}`, decisionSource)}</span>}
            </li>
          ))}
        </ol>
      )}
      {completedAt && (verification ? (
        <Notice compact tone={verification.stillTriggered ? "warning" : "success"}>
          {t(verification.stillTriggered ? "remediation.triggered" : "remediation.within", {
            at: date(verification.at), name, value: reading(verification.value),
          })}
        </Notice>
      ) : <p className="text-[var(--text-muted)]">{t("remediation.unverified")}</p>)}
    </section>
  );
}
