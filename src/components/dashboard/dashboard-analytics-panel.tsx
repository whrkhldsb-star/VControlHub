"use client";

import { useMemo } from "react";

import { api } from "@/lib/http/api-client";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { formatBytes } from "@/lib/format/bytes";
import { formatShortTime } from "@/lib/datetime/format";
import { appTimeZoneDateKey, shiftAppTimeZoneDay } from "@/lib/datetime/time-zone";
import { useI18n } from "@/lib/i18n/use-locale";
import { EmptyState } from "@/components/page-shell";
import { Notice } from "@/components/ui-primitives";

type ServerMetricPoint = {
  time: string;
  cpu: number;
  memory: number;
  disk: number;
};

type DownloadTrendPoint = {
  date: string;
  completed: number;
  failed: number;
  running: number;
  pending: number;
};

type AuditTrendPoint = {
  date: string;
  total: number;
};

type ImageBedTrendPoint = {
  date: string;
  count: number;
  size: number;
};

type DashboardAnalytics = {
  asOf?: string;
  timeZone?: string;
  servers?: ServerMetricPoint[];
  downloads?: DownloadTrendPoint[];
  audit?: AuditTrendPoint[];
  imageBed?: ImageBedTrendPoint[];
};

export type DashboardAnalyticsVisibility = {
  servers: boolean;
  downloads: boolean;
  audit: boolean;
  imageBed: boolean;
};

/**
 * "M/D" of a day key. A "YYYY-MM-DD" is a calendar day already (the
 * application's): parsed as a Date it is UTC midnight, which a browser west
 * of UTC showed as the day before.
 */
export function formatShortDate(value: string) {
  const dayKey = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dayKey) return `${Number(dayKey[2])}/${Number(dayKey[3])}`;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

/** Every day up to today, with `empty` where nothing happened: the server leaves such a day out, and the bars beside it closed the gap. */
export function everyDay<T extends { date: string }>(points: readonly T[], days: number, empty: Omit<T, "date">, now = new Date(), timeZone?: string): T[] {
  const byDay = new Map(points.map((point) => [point.date, point]));
  return Array.from({ length: days }, (_, index) => appTimeZoneDateKey(shiftAppTimeZoneDay(now, index - days + 1, timeZone), timeZone))
    .map((date) => byDay.get(date) ?? ({ ...empty, date } as T));
}

function clampPercent(value: number) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

const allTrends: DashboardAnalyticsVisibility = { servers: true, downloads: true, audit: true, imageBed: true };

export function DashboardAnalyticsPanel({ visible = allTrends }: { visible?: DashboardAnalyticsVisibility }) {
  const { locale, t } = useI18n();
  const anyAllowed = Object.values(visible).some(Boolean);
  // The series labels are worded in the request's language: a language switch reads them again.
  const analytics = useApiResource({
    key: anyAllowed ? JSON.stringify([locale, visible]) : null,
    fetcher: (signal) => api.get<DashboardAnalytics>("/api/dashboard/analytics?type=all", { signal }),
    errorFallback: t("dashboard.analytics.load-error"),
  });
  const { data, loading } = analytics;
  const error = analytics.error ?? "";

  const latestServerMetric = data?.servers?.at(-1);
  const { downloads, audit, images } = useMemo(() => {
    const asOf = data?.asOf ? new Date(data.asOf) : new Date();
    return {
      downloads: everyDay(data?.downloads ?? [], 7, { completed: 0, failed: 0, running: 0, pending: 0 }, asOf, data?.timeZone),
      audit: everyDay(data?.audit ?? [], 30, { total: 0 }, asOf, data?.timeZone),
      images: everyDay(data?.imageBed ?? [], 7, { count: 0, size: 0 }, asOf, data?.timeZone),
    };
  }, [data]);
  const downloadTotals = downloads.reduce(
    (acc, item) => ({
      completed: acc.completed + (item.completed ?? 0),
      failed: acc.failed + (item.failed ?? 0),
      running: acc.running + (item.running ?? 0),
      pending: acc.pending + (item.pending ?? 0),
    }),
    { completed: 0, failed: 0, running: 0, pending: 0 },
  );

  if (!anyAllowed) return null;
  const showServers = visible.servers && data?.servers !== undefined;
  const showDownloads = visible.downloads && data?.downloads !== undefined;
  const showAudit = visible.audit && data?.audit !== undefined;
  const showImageBed = visible.imageBed && data?.imageBed !== undefined;
  const visibleCardCount = [showServers, showDownloads, showAudit, showImageBed].filter(Boolean).length;
  if (!loading && !error && data && visibleCardCount === 0) return null;

  return (
    <section
      data-dashboard-widget="analytics"
      data-surface-panel
      data-card
      className="mt-6 space-y-4 p-4 sm:p-5"
      aria-labelledby="dashboard-analytics-title"
    >
      <div className="flex flex-col gap-2 border-b border-[var(--border-subtle)] pb-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 id="dashboard-analytics-title" className="ui-title-section">{t("dashboard.data-trends")}</h2>
          {visibleCardCount === 4 && <p className="mt-1 text-xs leading-5 text-[var(--text-muted)]">{t("dashboard.analytics.description")}</p>}
        </div>
        {loading ? <span className="text-xs font-medium text-[var(--accent)]">{t("dashboard.analytics.loading")}</span> : null}
      </div>

      {error ? (
        <Notice tone="warning">{t("dashboard.analytics.unavailable")}{t("common.colon")}{error}</Notice>
      ) : null}

      {!loading && !error && data ? (
        <div className={visibleCardCount > 1 ? "mt-4 grid gap-4 xl:grid-cols-2" : "mt-4 grid gap-4"}>
          {showServers ? (
            <div data-inset className="p-4">
              <div className="flex items-center justify-between gap-3">
                <h3 className="ui-title-group">{t("dashboard.analytics.server-trend")}</h3>
                {latestServerMetric ? <span className="text-xs text-[var(--text-muted)]">{t("dashboard.analytics.recent")} {formatShortTime(latestServerMetric.time, locale)}</span> : null}
              </div>
              {data.servers?.length ? (
                <div className="mt-4 space-y-3" data-testid="server-analytics-chart">
                  <MetricLine label="CPU" value={clampPercent(latestServerMetric?.cpu ?? 0)} color="emerald" />
                  <MetricLine label={t("monitoring.memory")} value={clampPercent(latestServerMetric?.memory ?? 0)} color="blue" />
                  <MetricLine label={t("monitoring.disk")} value={clampPercent(latestServerMetric?.disk ?? 0)} color="amber" />
                  {/* CPU is the metric that moves within a day; disk barely changes, so
                      bars of max(cpu, memory, disk) were a flat row. Absolute 0–100 % scale. */}
                  <SparkBars
                    points={data.servers.map((point) => ({ label: formatShortTime(point.time, locale), value: clampPercent(point.cpu) }))}
                    color="cyan"
                    scaleMax={100}
                    unit="%"
                    caption={t("dashboard.analytics.cpu-bars")}
                  />
                </div>
              ) : (
                <EmptyAnalyticsState text={t("dashboard.analytics.no-server-metrics")} />
              )}
            </div>
          ) : null}

          {showDownloads ? (
            <div data-inset className="p-4">
              <h3 className="ui-title-group">{t("dashboard.analytics.download-trend")}</h3>
              {data.downloads?.length ? (
                <div className="mt-4" data-testid="download-analytics-chart">
                  <div className="grid grid-cols-4 gap-2 text-xs">
                    <MiniStat label={t("dashboard.completed")} value={downloadTotals.completed} color="emerald" />
                    <MiniStat label={t("dashboard.failed")} value={downloadTotals.failed} color="rose" />
                    <MiniStat label={t("dashboard.running")} value={downloadTotals.running} color="cyan" />
                    <MiniStat label={t("dashboard.analytics.pending")} value={downloadTotals.pending} color="amber" />
                  </div>
                  <StackedDownloadBars points={downloads} />
                </div>
              ) : (
                <EmptyAnalyticsState text={t("dashboard.analytics.no-downloads")} />
              )}
            </div>
          ) : null}

          {showAudit ? (
            <div data-inset className="p-4">
              <h3 className="ui-title-group">{t("dashboard.analytics.audit-activity")}</h3>
              {data.audit?.length ? (
                <SparkBars
                  points={audit.map((point) => ({ label: formatShortDate(point.date), value: point.total }))}
                  color="violet"
                  caption={t("dashboard.analytics.audit-total", { count: audit.reduce((sum, point) => sum + point.total, 0), max: Math.max(...audit.map((point) => point.total)) })}
                />
              ) : (
                <EmptyAnalyticsState text={t("dashboard.analytics.no-audit")} />
              )}
            </div>
          ) : null}

          {showImageBed ? (
            <div data-inset className="p-4">
              <h3 className="ui-title-group">{t("dashboard.analytics.image-bed")}</h3>
              {data.imageBed?.length ? (
                <div className="mt-4">
                  <SparkBars
                    points={images.map((point) => ({ label: formatShortDate(point.date), value: point.count }))}
                    color="pink"
                    caption={t("dashboard.analytics.image-total", {
                      count: images.reduce((sum, point) => sum + point.count, 0),
                      size: formatBytes(images.reduce((sum, point) => sum + point.size, 0), { zero: "0 B", fallback: "0 B" }),
                    })}
                  />
                </div>
              ) : (
                <EmptyAnalyticsState text={t("dashboard.analytics.no-image-bed")} />
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function MetricLine({ label, value, color }: { label: string; value: number; color: "emerald" | "blue" | "amber" }) {
  const colors = {
    emerald: "bg-[var(--chart-2)]",
    blue: "bg-[var(--chart-4)]",
    amber: "bg-[var(--chart-3)]",
  };
  return (
    <div>
      <div className="mb-1 flex items-center justify-between text-xs text-[var(--text-secondary)]">
        <span>{label}</span>
        <span>{value}%</span>
      </div>
      <div className="h-1.5 rounded-full bg-[var(--surface-elevated)]">
        <div className={`h-full rounded-full ${colors[color]}`} style={{ width: `${value}%` }} />
      </div>
    </div>
  );
}

/** Thin out x labels: show at most ~7 to prevent truncation on dense charts. */
function labelInterval(pointCount: number) {
  return Math.ceil(pointCount / 7);
}

/** Axis labels centred under their bars; only every few are shown. */
function AxisLabels({ labels }: { labels: string[] }) {
  const interval = labelInterval(labels.length);
  const last = labels.length - 1;
  // The final label is worth showing only when it does not collide with the
  // previous tick (e.g. 11:00 and 12:00 side by side).
  const showLast = last % interval === 0 || last % interval >= Math.ceil(interval * 0.6);
  return (
    <div className="relative mt-1.5 h-4" aria-hidden="true">
      {labels.map((label, index) => {
        if (!(index % interval === 0 || (index === last && showLast))) return null;
        const left = ((index + 0.5) / labels.length) * 100;
        return (
          <span
            key={`${label}-${index}`}
            className="absolute top-0 -translate-x-1/2 whitespace-nowrap text-[11px] tabular-nums text-[var(--text-muted)]"
            style={{ left: `${left}%` }}
          >
            {label}
          </span>
        );
      })}
    </div>
  );
}

function SparkBars({ points, color, scaleMax, unit = "", caption }: {
  points: Array<{ label: string; value: number }>;
  color: "cyan" | "violet" | "pink";
  /** Fixed top of the scale (e.g. 100 for percentages); defaults to the largest value. */
  scaleMax?: number;
  unit?: string;
  caption?: string;
}) {
  const { t } = useI18n();
  const max = scaleMax ?? Math.max(1, ...points.map((point) => point.value));
  const colors = {
    cyan: "bg-[var(--chart-1)]",
    violet: "bg-[var(--chart-5)]",
    pink: "bg-[var(--chart-4)]",
  };
  return (
    <div className="mt-4" aria-label={t("dashboardAnalytics.trendChart")}>
      <div className="flex h-20 items-end gap-[3px] border-b border-[var(--chart-grid)]">
        {points.map((point, index) => (
          // The whole height answers the pointer; a bar stays a bar when there are only a few.
          <div key={`${point.label}-${index}`} className="group flex h-full min-w-0 flex-1 items-end justify-center" title={`${point.label}: ${point.value}${unit}`}>
            {point.value > 0 ? (
              <div className={`w-full max-w-5 rounded-t-sm opacity-85 transition-opacity group-hover:opacity-100 ${colors[color]}`} style={{ height: `${Math.max(4, (point.value / max) * 100)}%` }} />
            ) : null}
          </div>
        ))}
      </div>
      <AxisLabels labels={points.map((point) => point.label)} />
      {caption ? <p className="mt-1 text-[11px] text-[var(--text-muted)]">{caption}</p> : null}
    </div>
  );
}

function StackedDownloadBars({ points }: { points: DownloadTrendPoint[] }) {
  const { t } = useI18n();
  const max = Math.max(
    1,
    ...points.map((point) => point.completed + point.failed + point.running + point.pending),
  );
  return (
    <div className="mt-4" aria-label={t("dashboardAnalytics.downloadTrend")}>
      <div className="flex h-20 items-end gap-[3px] border-b border-[var(--chart-grid)]">
        {points.map((point) => {
          const total = point.completed + point.failed + point.running + point.pending;
          return (
            <div key={point.date} className="flex h-full min-w-0 flex-1 items-end justify-center" title={`${point.date}: ${total}`}>
              {total > 0 ? (
                <div className="flex w-full max-w-5 flex-col justify-end overflow-hidden rounded-t-sm" style={{ height: `${Math.max(4, (total / max) * 100)}%` }}>
                  <Segment value={point.failed} total={total} className="bg-[var(--chart-6)]" />
                  <Segment value={point.running} total={total} className="bg-[var(--chart-1)]" />
                  <Segment value={point.pending} total={total} className="bg-[var(--chart-3)]" />
                  <Segment value={point.completed} total={total} className="bg-[var(--chart-2)]" />
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      <AxisLabels labels={points.map((point) => formatShortDate(point.date))} />
    </div>
  );
}

function Segment({ value, total, className }: { value: number; total: number; className: string }) {
  if (value <= 0 || total <= 0) return null;
  return <div className={className} style={{ height: `${Math.max(8, (value / total) * 100)}%` }} />;
}

function MiniStat({ label, value, color }: { label: string; value: number; color: "emerald" | "rose" | "cyan" | "amber" }) {
  const colors = {
    emerald: "text-[var(--success)] border-[var(--success-border)] bg-[var(--success-bg)]",
    rose: "text-[var(--danger)] border-[var(--danger-border)] bg-[var(--danger-bg)]",
    cyan: "text-[var(--accent)] border-[var(--accent-border)] bg-[var(--accent-bg)]",
    amber: "text-[var(--warning)] border-[var(--warning-border)] bg-[var(--warning-bg)]",
  };
  return (
    <div className={`rounded-lg border px-3 py-2 ${colors[color]}`}>
      <div className="text-xs opacity-75">{label}</div>
      <div className="text-base font-semibold">{value}</div>
    </div>
  );
}

function EmptyAnalyticsState({ text }: { text: string }) {
  return (
    <div className="mt-4">
      <EmptyState>{text}</EmptyState>
    </div>
  );
}
