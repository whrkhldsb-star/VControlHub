"use client";

import { useState } from "react";
import { api } from "@/lib/http/api-client";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useI18n } from "@/lib/i18n/use-locale";
import { formatDateTime } from "@/lib/datetime/format";
import { formatBytes } from "@/lib/format/bytes";
import { InlineLoading, Notice } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { useClientName } from "@/lib/ui/use-device-name";

type Activity = {
  total: number; view: number; download: number; stream: number; passwordAttempt: number; bytesSent: string;
};

type Report = {
  range: { days: number; action: string };
  totals: Activity & { uniqueIps: number };
  byShare: Array<Activity & { shareId: string; name: string; path: string }>;
  logs: Array<{ id: string; action: string; ip: string | null; userAgent: string | null; accessedAt: string; bytesSent: string | null; share: { name: string | null; path: string } }>;
};

/** The figures of one link, in the order of the columns. */
const COUNTS = ["total", "view", "download", "stream", "passwordAttempt", "bytesSent"] as const;

/** On a phone a row is a small block: its cells have neither the padding nor the line of a table. */
const PLAIN_CELL = "max-sm:!border-0 max-sm:!p-0";

export function ShareAccessReport() {
  const { t, locale } = useI18n();
  const clientName = useClientName();
  const [days, setDays] = useState("30");
  const [action, setAction] = useState("all");
  // A new range or action supersedes the previous read: its late answer never lands.
  const query = `days=${encodeURIComponent(days)}&action=${encodeURIComponent(action)}`;
  const access = useApiResource({
    key: query,
    fetcher: async (signal) => (await api.get<{ report: Report }>(`/api/shares/access-report?${query}&limit=100`, { signal })).report,
    keepPreviousData: true,
    errorFallback: t("sharesPage.report.error"),
  });
  const { data: report, loading, error } = access;

  const exportHref = `/api/shares/access-report?${query}&limit=500&format=csv`;

  return (
    <section className="mb-6 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] py-4">
        <h2 className="ui-title-section">{t("sharesPage.report.title")}</h2>
        <div className="flex flex-wrap gap-2">
          <select
            aria-label={t("sharesPage.report.range")}
            value={days}
            onChange={(e) => setDays(e.target.value)}
            className={cn(UI_INPUT, "w-auto text-xs")}
          >
            <option value="7">{t("sharesPage.report.days7")}</option>
            <option value="30">{t("sharesPage.report.days30")}</option>
            <option value="90">{t("sharesPage.report.days90")}</option>
          </select>
          <select
            aria-label={t("sharesPage.report.action")}
            value={action}
            onChange={(e) => setAction(e.target.value)}
            className={cn(UI_INPUT, "w-auto text-xs")}
          >
            <option value="all">{t("sharesPage.report.all")}</option>
            <option value="view">{t("sharesPage.accessLogs.action.view")}</option>
            <option value="download">{t("sharesPage.accessLogs.action.download")}</option>
            <option value="stream">{t("sharesPage.accessLogs.action.stream")}</option>
            <option value="password_attempt">{t("sharesPage.accessLogs.action.password_attempt")}</option>
          </select>
          <a href={exportHref} data-action-button data-variant="outline">{t("sharesPage.report.export")}</a>
        </div>
      </div>
      {loading ? (
        <InlineLoading label={t("sharesPage.accessLogs.loading")} className="py-5" />
      ) : error ? (
        <Notice tone="danger" className="my-5" action={{ label: t("common.retry"), onClick: () => void access.reload() }}>{error}</Notice>
      ) : report ? (
        <div className="py-5">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-7">
            {([...COUNTS, "uniqueIps"] as const).map((key) => (
              <div key={key} className="min-w-0 border-l border-[var(--border)] pl-3">
                <p className="text-xs text-[var(--text-muted)]">{t(`sharesPage.report.${key}`)}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums">{key === "bytesSent" ? formatBytes(report.totals[key]) : report.totals[key]}</p>
              </div>
            ))}
          </div>
          <p className="mt-3 text-xs text-[var(--text-muted)]">{t("sharesPage.report.trafficHint")}</p>

          {/* Columns from a tablet on; on a phone each link and each visit is a line of its own with its figures under it. */}
          <div role="region" aria-label={t("sharesPage.report.share")} tabIndex={0} className="mt-5 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="max-sm:sr-only">
                <tr className="border-b border-[var(--border)] text-xs text-[var(--text-muted)]">
                  <th scope="col" className="pb-2 text-left font-medium">{t("sharesPage.report.share")}</th>
                  {COUNTS.map((key) => <th key={key} scope="col" className="w-24 pb-2 text-right font-medium">{t(`sharesPage.report.${key}`)}</th>)}
                </tr>
              </thead>
              <tbody>
                {report.byShare.slice(0, 20).map((row) => (
                  <tr key={row.shareId} className="border-b border-[var(--border-subtle)] max-sm:grid max-sm:grid-cols-3 max-sm:gap-x-2 max-sm:gap-y-1.5 max-sm:py-3">
                    <td className={cn("py-2 pr-4 max-sm:col-span-3 max-sm:min-w-0", PLAIN_CELL)}>
                      <span className="line-clamp-2 break-words font-medium" title={row.name}>{row.name}</span>
                      {row.path !== row.name ? <span className="block break-all text-xs text-[var(--text-muted)] max-sm:truncate" title={row.path}>/{row.path}</span> : null}
                    </td>
                    {COUNTS.map((key) => (
                      <td key={key} className={cn("text-right tabular-nums max-sm:text-left", PLAIN_CELL)}>
                        <span className="block text-xs text-[var(--text-muted)] sm:hidden">{t(`sharesPage.report.${key}`)}</span>
                        {key === "bytesSent" ? formatBytes(row[key]) : row[key]}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            {report.byShare.length === 0 && <p className="py-4 text-sm text-[var(--text-muted)]">{t("sharesPage.report.empty")}</p>}
          </div>

          {report.logs.length > 0 ? (
            <div role="region" aria-label={t("sharesPage.report.recent")} tabIndex={0} className="mt-6 overflow-x-auto">
              <h3 className="ui-title-group mb-2">{t("sharesPage.report.recent")}</h3>
              <table className="w-full text-xs">
                <thead className="max-sm:sr-only">
                  <tr className="border-b border-[var(--border)] text-left text-[var(--text-muted)]">
                    <th scope="col" className="pb-2 font-medium">{t("sharesPage.report.share")}</th>
                    <th scope="col" className="pb-2 font-medium">{t("sharesPage.accessLogs.action")}</th>
                    <th scope="col" className="pb-2 font-medium">{t("sharesPage.accessLogs.ip")}</th>
                    <th scope="col" className="pb-2 font-medium">{t("sharesPage.report.userAgent")}</th>
                    <th scope="col" className="pb-2 text-right font-medium">{t("sharesPage.accessLogs.time")}</th>
                  </tr>
                </thead>
                <tbody>
                  {report.logs.slice(0, 50).map((log) => (
                    <tr key={log.id} className="border-b border-[var(--border-subtle)] max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-x-3 max-sm:gap-y-0.5 max-sm:py-2.5">
                      <td className={cn("max-w-80 truncate py-2 pr-3 text-[var(--text-primary)]", PLAIN_CELL)} title={log.share.path}>{log.share.name || log.share.path}</td>
                      <td className={cn("pr-3 max-sm:text-right", PLAIN_CELL)}>
                        {t(`sharesPage.accessLogs.action.${log.action}`)}
                        {log.bytesSent != null && <span className="ml-2 tabular-nums">{formatBytes(log.bytesSent)}</span>}
                      </td>
                      <td className={cn("pr-3 font-mono text-[var(--text-muted)]", PLAIN_CELL)}>{log.ip || "-"}</td>
                      <td className={cn("max-w-48 truncate pr-3 text-[var(--text-muted)] max-sm:order-last max-sm:col-span-2 max-sm:max-w-none", PLAIN_CELL)} title={log.userAgent || undefined}>{clientName(log.userAgent) ?? "-"}</td>
                      <td className={cn("whitespace-nowrap text-right text-[var(--text-muted)]", PLAIN_CELL)}>{formatDateTime(log.accessedAt, locale)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
