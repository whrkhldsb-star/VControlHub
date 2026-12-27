"use client";

import { useState } from "react";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { ExecutionEvidence } from "@/components/execution-evidence";
import { StatusBadge } from "@/components/status-badge";
import { Disclosure } from "@/components/ui/disclosure";
import { InlineLoading, Notice } from "@/components/ui-primitives";
import { formatDateTime } from "@/lib/datetime/format";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { labelOr, type TFn } from "@/lib/i18n/core";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { localizeRequestTitle } from "@/lib/i18n/request-title";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ServerActivityItem } from "@/lib/server/activity";
import { commandRequestHref } from "@/lib/ui/deep-links";
import { commandStatusLine } from "./server-labels";

function activityLabels(item: ServerActivityItem, t: TFn) {
  switch (item.kind) {
    case "command":
      return {
        label: item.title ? localizeRequestTitle(item.title, t) : t("serverOverviewDetails.activity.hidden"),
        status: commandStatusLine(item.requestStatus, item.status, t),
        href: commandRequestHref(item.id),
      };
    case "incident":
      return {
        label: [labelOr(t, `alertRulesPage.createForm.metric.${item.metric}`, item.metric), item.ruleName].join(" · "),
        status: t(item.status === "OPEN" ? "alertRulesPage.incidents.open"
          : item.status === "ACKNOWLEDGED" ? "alertRulesPage.incidents.acked" : "alertRulesPage.incidents.focusResolved"),
        href: `/alert-rules?incident=${encodeURIComponent(item.id)}`,
      };
    case "backup":
      return {
        label: labelOr(t, `vpsBackup.preset.${item.backupType}`, item.backupType),
        status: getDomainStatusLabel(t, item.status),
      };
  }
}

export function ServerActivity({ serverId, onOpenBackup }: { serverId: string; onOpenBackup?: (id: string) => void }) {
  const { t, locale } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const url = `/api/servers/${encodeURIComponent(serverId)}/activity`;
  const { data, loading, error, reload } = useApiResource({
    key: expanded ? url : null,
    fetcher: signal => api.get<{ activity: ServerActivityItem[] }>(url, { signal }),
  });
  return (
    <Disclosure title={t("serverOverviewDetails.activity.title")} onToggle={event => setExpanded(event.currentTarget.open)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-[var(--text-muted)]">{t("serverOverviewDetails.activity.order")}</p>
        <ActionButton variant="ghost" size="sm" loading={loading} onClick={() => void reload()}>{t("common.refresh")}</ActionButton>
      </div>
      {error ? <Notice tone="warning">{error}</Notice> : null}
      {loading && !data ? <InlineLoading label={t("common.loading")} /> : null}
      {!loading && !error && data?.activity.length === 0 ? (
        <p className="mt-2 text-sm text-[var(--text-muted)]">{t("serverOverviewDetails.activity.empty")}</p>
      ) : null}
      <ol className="divide-y divide-[var(--border-subtle)]">
        {data?.activity.map(item => {
          const { label, status, href } = activityLabels(item, t);
          const tone = item.status === "FAILED" || item.status === "OPEN" ? "danger"
            : item.status === "COMPLETED" || item.status === "RESOLVED" ? "success" : "neutral";
          return (
            <li key={`${item.kind}:${item.id}`} className="flex flex-wrap items-center justify-between gap-2 py-3">
              <div className="min-w-0 flex-1 basis-52 space-y-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--text-muted)]">
                  <span>{t(`serverOverviewDetails.activity.${item.kind}`)}</span>
                  <time dateTime={item.at}>{formatDateTime(item.at, locale)}</time>
                  <StatusBadge tone={tone}>{status}</StatusBadge>
                </div>
                <p className="text-sm text-[var(--text-primary)] [overflow-wrap:anywhere]">{label}</p>
                {item.kind === "command" ? <ExecutionEvidence target={item} translate={t} /> : null}
              </div>
              {href ? (
                <ButtonLink variant="secondary" size="sm" href={href}>{t("serverOverviewDetails.activity.view")}</ButtonLink>
              ) : onOpenBackup ? (
                <ActionButton variant="secondary" size="sm" onClick={() => onOpenBackup(item.id)}>{t("serverOverviewDetails.activity.view")}</ActionButton>
              ) : null}
            </li>
          );
        })}
      </ol>
    </Disclosure>
  );
}
