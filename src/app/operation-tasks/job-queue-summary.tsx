"use client";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { StatusBadge } from "@/components/status-badge";
import { Disclosure } from "@/components/ui/disclosure";
import { Notice } from "@/components/ui-primitives";
import { formatDateTime } from "@/lib/datetime/format";
import { api } from "@/lib/http/api-client";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import { getTaskTypeLabel } from "@/lib/i18n/domain-labels";
import { useI18n } from "@/lib/i18n/use-locale";
import type { JobBacklogMetrics } from "@/lib/job/metrics";

/** The durable queue has its own scope and refresh cadence, independent of the task list's search and filters. */
export function JobQueueSummary() {
  const { t, locale } = useI18n();
  const { data, updatedAt, loading, refreshing, refresh, error } = useResourcePolling({
    key: "/api/jobs/backlog",
    fetcher: (signal) => api.get<{ metrics: JobBacklogMetrics }>("/api/jobs/backlog", { signal }),
    intervalSeconds: 60,
    maxBackoffSeconds: 300,
    timeoutMs: 15_000,
  });
  const metrics = data?.metrics;
  const wait = metrics?.oldestReadyMs;
  const duration = wait == null ? null : new Intl.NumberFormat(locale, {
    style: "unit",
    unit: wait >= 60_000 ? "minute" : "second",
    unitDisplay: "short",
  }).format(Math.floor(wait / (wait >= 60_000 ? 60_000 : 1_000)));

  return (
    <Disclosure
      title={<span className="flex flex-wrap items-center gap-2">
        {t("operationTasks.queue.title")}
        {metrics?.expiredLease ? (
          <StatusBadge tone="danger">{t("operationTasks.queue.expired", { count: metrics.expiredLease })}</StatusBadge>
        ) : null}
        {error ? <StatusBadge tone="warning">{t("operationTasks.queue.stale")}</StatusBadge> : null}
      </span>}
      description={metrics ? t("operationTasks.queue.summary", {
        ready: metrics.ready, running: metrics.running,
        completed: metrics.completedLastHour, failed: metrics.failedLastHour,
      }) : loading ? t("common.loading") : undefined}
    >
      <div className="space-y-3">
        {error ? <Notice tone="warning">{error}</Notice> : null}
        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
          {metrics ? (
            <>
              <span>{t("operationTasks.queue.scheduled", { count: metrics.scheduled })}</span>
              {duration ? <span>{t("operationTasks.queue.longest", { duration })}</span> : null}
              {!metrics.expiredLease ? <span>{t("operationTasks.queue.expired", { count: 0 })}</span> : null}
            </>
          ) : null}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {updatedAt ? <time dateTime={new Date(updatedAt).toISOString()}>{formatDateTime(new Date(updatedAt), locale)}</time> : null}
            <ActionButton size="sm" variant="secondary" loading={refreshing || loading} onClick={() => void refresh()}>
              {t("operationTasks.queue.refresh")}
            </ActionButton>
          </div>
        </div>
        {metrics?.byType.length ? (
          <ul className="grid gap-x-5 sm:grid-cols-2">
            {metrics.byType.map(({ type, pending, running, failed }) => (
              <li key={type} className="flex flex-wrap items-center justify-between gap-x-2 border-t border-[var(--border-subtle)] py-1">
                <ButtonLink size="sm" variant="ghost" href={`/operation-tasks?type=${encodeURIComponent(type)}&sort=attention`}>
                  {getTaskTypeLabel(t, type)}
                </ButtonLink>
                <span className="text-xs tabular-nums text-[var(--text-muted)]">
                  {t("operationTasks.queue.typeCounts", { pending, running, failed })}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </Disclosure>
  );
}
