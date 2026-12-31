"use client";

import { useState } from "react";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { Disclosure } from "@/components/ui/disclosure";
import { InlineLoading, Notice } from "@/components/ui-primitives";
import { formatDateTime } from "@/lib/datetime/format";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { quickServiceStatusLabel } from "@/lib/quick-service/status-label";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ServerDiagnosis } from "@/lib/server/diagnosis";
import { commandRequestHref, deploymentRunHref } from "@/lib/ui/deep-links";

function percent(value?: number | null) {
  return value == null ? "—" : `${Number(value.toFixed(1))}%`;
}

function DiagnosisEvidence({ data }: { data: ServerDiagnosis }) {
  const { t, locale } = useI18n();
  const { current, previous, cpuPeakSample } = data;
  const evidence = [
    ...(data.deployments ?? []).map(run => ({ ...run, href: deploymentRunHref(run.id), label: t("serverOverviewDetails.diagnosis.deploy") })),
    ...(data.executions ?? []).map(run => ({ ...run, href: commandRequestHref(run.id), label: t("serverOverviewDetails.activity.command") })),
    ...(data.incidents ?? []).map(event => ({
      ...event, href: `/alert-rules?incident=${encodeURIComponent(event.id)}`, label: t("serverOverviewDetails.activity.incident"),
    })),
  ].sort((a, b) => b.at.localeCompare(a.at));
  return (
    <div className="space-y-3 text-sm">
      {current ? (
        <>
          <p>{t("serverOverviewDetails.diagnosis.coverage", {
            samples: current.samples, offline: current.offline, at: formatDateTime(current.lastSample, locale),
          })}</p>
          <dl className="grid grid-cols-2 gap-2">
            {([
              ["cpuAverage", "serverOverviewDetails.diagnosis.average"],
              ["cpuPeak", "serverOverviewDetails.diagnosis.peak"],
              ["memoryPeak", "serverOverviewDetails.diagnosis.memory"],
              ["diskPeak", "serverOverviewDetails.diagnosis.disk"],
            ] as const).map(([field, key]) => (
              <div key={field} data-inset className="p-2">
                <dt className="text-xs text-[var(--text-muted)]">{t(key)}</dt>
                <dd className="tabular-nums">{percent(current[field])} <span className="text-xs text-[var(--text-muted)]">
                  {t("serverOverviewDetails.diagnosis.previous", { value: percent(previous?.[field]) })}
                </span></dd>
              </div>
            ))}
          </dl>
          {cpuPeakSample && <p>{t("serverOverviewDetails.diagnosis.atPeak", {
            at: formatDateTime(cpuPeakSample.createdAt, locale), processes: cpuPeakSample.processCount ?? "—",
            load: cpuPeakSample.load1 ?? "—", connections: cpuPeakSample.tcpConnections ?? "—",
          })}</p>}
        </>
      ) : <p>{t("serverOverviewDetails.diagnosis.noSamples")}</p>}
      {data.deploymentBeforePeak && (
        <ButtonLink href={deploymentRunHref(data.deploymentBeforePeak.id)} variant="ghost" size="xs">
          {data.deploymentBeforePeak.secondsBefore < 60
            ? t("serverOverviewDetails.diagnosis.justBeforePeak")
            : t("serverOverviewDetails.diagnosis.beforePeak", { minutes: Math.floor(data.deploymentBeforePeak.secondsBefore / 60) })}
        </ButtonLink>
      )}
      {data.containers?.length ? (
        <Disclosure title={t("serverOverviewDetails.diagnosis.containers")}>
          <ul className="space-y-1 text-xs">
            {data.containers.map(service => (
              <li key={service.slug}>{service.slug} · {quickServiceStatusLabel(t, service.status)} · {formatDateTime(service.recordedAt, locale)}</li>
            ))}
          </ul>
        </Disclosure>
      ) : null}
      {data.lastSevenDays.some(day => day.cpuPeak !== null) && (
        <Disclosure title={t("serverOverviewDetails.diagnosis.daily")}>
          <ul className="space-y-1 text-xs tabular-nums">
            {data.lastSevenDays.map(day => (
              <li key={day.date} className="flex flex-wrap justify-between gap-2">
                <span>{day.date}</span><span>{percent(day.cpuAverage)} / {percent(day.cpuPeak)}</span>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
      {evidence.length > 0 && (
        <Disclosure title={t("serverOverviewDetails.diagnosis.evidence", { count: evidence.length })}>
          <ul className="space-y-1">
            {evidence.map(item => (
              <li key={item.href} className="flex flex-wrap items-center justify-between gap-1 text-xs">
                <span>{formatDateTime(item.at, locale)} · {getDomainStatusLabel(t, item.status)}</span>
                {"logCount" in item && <span>{t("serverOverviewDetails.diagnosis.logs", { count: item.logCount })}</span>}
                <ButtonLink href={item.href} variant="ghost" size="xs">{item.label}</ButtonLink>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
    </div>
  );
}

export function ServerDiagnosisPanel({ serverId }: { serverId: string }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const url = `/api/servers/${encodeURIComponent(serverId)}/diagnosis`;
  const { data, loading, error, reload } = useApiResource({
    key: expanded ? url : null, fetcher: signal => api.get<ServerDiagnosis>(url, { signal }),
  });
  return (
    <Disclosure title={t("serverOverviewDetails.diagnosis.title")} onToggle={event => setExpanded(event.currentTarget.open)}>
      {error && <Notice tone="warning">{error}</Notice>}
      {loading && !data && <InlineLoading label={t("common.loading")} />}
      {data && <DiagnosisEvidence data={data} />}
      <ActionButton size="sm" variant="ghost" loading={loading} onClick={() => void reload()}>{t("common.refresh")}</ActionButton>
    </Disclosure>
  );
}
