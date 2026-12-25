"use client";

/**
 * Card view for a single VPS node plus the small format helpers shared
 * with the table view.
 */

import { formatBytes } from "@/lib/format/bytes";
import { ArrowDown, ArrowUp } from "@/components/icons";
import { nodeErrorText } from "./node-error";
import { isUnmanageable } from "@/lib/monitoring/manageability";
import { NodeSampleTiming } from "./node-sample-timing";
import { formatShortDate, formatShortTime } from "@/lib/datetime/format";
import { formatDuration } from "@/lib/public-status/format";

import { healthStatusBadgeTone, statusLabelKey, statusToneClasses, unknownTone } from "@/components/health/health-status";
import { usageBarTone, usageColor } from "./usage-tone";
import type { MetricPoint, ServerHealth } from "./fleet-types";
import { TimeSeriesChart } from "@/components/charts/time-series-chart";
import { Notice, ProgressBar } from "@/components/ui-primitives";
import { StatusBadge } from "@/components/status-badge";
import { IconChevronDown } from "@/components/nav-icons";

/**
 * A transfer rate the health sweep measured in KiB per second (`networkInKbps` is a historical name: the value is
 * bytes / 1024 / seconds, and the alert rule form calls the same field KB/s). It was shown as kilobits with decimal
 * steps, so 10 MiB/s read as "10.2 Mbps" when it is about 84 Mbit/s.
 */
export function formatKibPerSecond(kibPerSecond: number | undefined): string {
  if (kibPerSecond === undefined || !Number.isFinite(kibPerSecond)) return "—";
  // Binary multiples get binary labels: the value is bytes/1024.
  if (kibPerSecond >= 1024 * 1024) return `${(kibPerSecond / (1024 * 1024)).toFixed(1)} GiB/s`;
  if (kibPerSecond >= 1024) return `${(kibPerSecond / 1024).toFixed(1)} MiB/s`;
  return `${Math.round(kibPerSecond)} KiB/s`;
}

/** "1.8 / 3.8 GB": a unit both sides share is said once. */
function usedOfTotal(used: string, total: string): string {
  const [amount, unit] = used.split(" ");
  return unit && total.endsWith(` ${unit}`) ? `${amount} / ${total}` : `${used} / ${total}`;
}

export function formatMem(usedMb?: number, totalMb?: number): string {
  if (usedMb === undefined || totalMb === undefined || totalMb <= 0) return "—";
  const fmt = (mb: number) =>
    mb >= 1024 ? `${(mb / 1024).toFixed(mb >= 10_240 ? 0 : 1)} GB` : `${Math.round(mb)} MB`;
  return usedOfTotal(fmt(usedMb), fmt(totalMb));
}

/** `df` writes "25G" and "7.3T"; the memory above it reads "3.8 GB". */
export function formatDisk(used?: string, total?: string): string {
  const label = (value?: string) => value?.replace(/^([\d.]+)([KMGTP])i?B?$/i, (_, amount: string, unit: string) => `${amount} ${unit.toUpperCase()}B`);
  const [a, b] = [label(used), label(total)];
  return a && b ? usedOfTotal(a, b) : a || b || "—";
}

/** How long the host has been up: in the page's language where the host's own words could be read. */
export const uptimeText = (server: ServerHealth, locale: "zh" | "en") =>
  server.uptimeSeconds !== undefined ? formatDuration(server.uptimeSeconds, locale) : server.uptime ?? "—";

function MetricBar({
  label,
  value,
  detail,
}: {
  label: string;
  value: number | undefined;
  detail?: string;
}) {
  if (value === undefined) {
    return (
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="text-[var(--text-muted)]">{label}</span>
          <span className="font-mono text-[var(--text-muted)]">—</span>
        </div>
        <ProgressBar label={label} value={0} />
      </div>
    );
  }
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="min-w-0 truncate text-[var(--text-muted)]">
          {label}
          {detail ? <span className="ml-2 tabular-nums">{detail}</span> : null}
        </span>
        <span className={`shrink-0 font-medium tabular-nums ${usageColor(value)}`}>{value.toFixed(1)}%</span>
      </div>
      <ProgressBar label={label} value={value} tone={usageBarTone(value)} />
    </div>
  );
}

/** A server somebody switched off: named, and not drawn as one that failed. */
function DisabledNode({ server, t }: { server: ServerHealth; t: (key: string) => string }) {
  return (
    <article data-card="" className="flex items-start justify-between gap-3 self-start p-4 opacity-80">
      <div className="min-w-0">
        <h3 className="ui-title-group min-w-0 break-words sm:truncate">{server.serverName}</h3>
        <p className="mt-1 truncate font-mono text-xs text-[var(--text-muted)]">{server.host}</p>
      </div>
      <StatusBadge tone="neutral" className="shrink-0">{t("vpsStatusPage.disabled")}</StatusBadge>
    </article>
  );
}

/** What the server received and sent this month, and since when it is counted if that is not the first. */
export function MonthTraffic({ server, locale, t }: { server: ServerHealth; locale: "zh" | "en"; t: (key: string, vars?: Record<string, string>) => string }) {
  const since = server.monthlyTrafficSince;
  return (
    <>
      <span className="inline-flex items-center gap-2">
        <span className="inline-flex items-center gap-0.5" title={t("vpsStatusPage.metric.netIn")}><ArrowDown size={12} aria-hidden /><span className="sr-only">{t("vpsStatusPage.metric.netIn")}</span>{formatBytes(server.monthlyRxBytes)}</span>
        <span className="inline-flex items-center gap-0.5" title={t("vpsStatusPage.metric.netOut")}><ArrowUp size={12} aria-hidden /><span className="sr-only">{t("vpsStatusPage.metric.netOut")}</span>{formatBytes(server.monthlyTxBytes)}</span>
      </span>
      {since ? (
        <span className="block text-xs text-[var(--text-muted)]">
          {t("vpsStatusPage.metric.monthTrafficSince", { time: `${formatShortDate(since, locale)} ${formatShortTime(since, locale)}` })}
        </span>
      ) : null}
    </>
  );
}

/** Usage over the last day; a sample while the server did not answer breaks the line. */
function NodeTrend({ history, name, locale, t }: { history: MetricPoint[]; name: string; locale: "zh" | "en"; t: (key: string) => string }) {
  const times = history.map((point) => Date.parse(point.t));
  const series = ([["cpu", "cpu", "var(--chart-1)"], ["mem", "memory", "var(--chart-2)"], ["disk", "disk", "var(--chart-5)"]] as const).map(([key, label, color]) => ({
    key, label: t(`healthPage.ui.${label}`), color,
    points: history.map((point, at) => ({ t: times[at]!, v: point.online ? point[key] : null })),
  }));
  return (
    <TimeSeriesChart
      ariaLabel={`${t("healthPage.ui.trend")} · ${name}`} from={times[0] ?? 0} to={times.at(-1) ?? 1} yMax={100} height={150} series={series}
      thresholds={[{ value: 80, color: "var(--warning)" }, { value: 95, color: "var(--danger)" }]}
      formatY={(value) => `${Math.round(value)}%`} formatX={(time) => formatShortTime(time, locale)}
      emptyLabel={t("healthPage.sparkline.noHistoryData")} tableLabel={t("publicStatus.history.table")} timeLabel={t("publicStatus.history.time")}
    />
  );
}

export function VpsNodeCard({
  server,
  expanded,
  onToggle,
  history,
  historyError,
  locale,
  t,
}: {
  server: ServerHealth;
  expanded: boolean;
  onToggle: () => void;
  history?: MetricPoint[];
  historyError?: string;
  locale: "zh" | "en";
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  if (!server.enabled) return <DisabledNode server={server} t={t} />;
  const sc = statusToneClasses[server.status] ?? unknownTone;
  const isOffline = server.status === "offline";
  const memDetail = formatMem(server.memUsedMb, server.memTotalMb);
  const diskDetail = formatDisk(server.diskUsedLabel, server.diskTotalLabel);

  return (
    <article data-card=""
      className={`group relative flex flex-col overflow-hidden p-0 transition duration-200 hover:-translate-y-0.5 ${
        server.status === "critical"
          ? "border-[var(--danger-border)]"
          : server.status === "warning"
            ? "border-[var(--warning-border)]"
            : "hover:border-[var(--border-strong,var(--border))]"
      }`}
    >
      <div
        className={`absolute inset-x-0 top-0 h-1 ${
          server.status === "healthy"
            ? "bg-[var(--success)]"
            : server.status === "warning"
              ? "bg-[var(--warning)]"
              : server.status === "critical"
                ? "bg-[var(--danger)]"
                : "bg-[var(--border)]"
        }`}
        aria-hidden
      />

      <div className="flex items-start justify-between gap-3 p-4 pb-3 pt-5">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="relative flex h-2.5 w-2.5 shrink-0">
              <span
                className={`absolute inline-flex h-full w-full rounded-full opacity-50 ${sc.dot} ${
                  !isOffline && server.status === "healthy" ? "animate-ping motion-reduce:animate-none" : ""
                }`}
              />
              <span className={`relative inline-flex h-2.5 w-2.5 rounded-full ${sc.dot}`} />
            </span>
            <h3 className="ui-title-group min-w-0 break-words sm:truncate">
              {server.serverName}
            </h3>
          </div>
          <p className="mt-1 truncate font-mono text-xs text-[var(--text-muted)]">{server.host}</p>
        </div>
        <StatusBadge tone={healthStatusBadgeTone(server.status)} className="shrink-0">
          {t(isUnmanageable(server) ? "vpsStatusPage.unmanageable" : statusLabelKey(server.status))}
        </StatusBadge>
      </div>

      <div className={`space-y-3 px-4 pb-3 ${isOffline && !expanded ? "max-sm:hidden" : ""}`}>
        <MetricBar label="CPU" value={server.cpu} />
        <MetricBar
          label={t("healthPage.ui.memory")}
          value={server.mem}
          detail={memDetail !== "—" ? memDetail : undefined}
        />
        <MetricBar
          label={t("healthPage.ui.disk")}
          value={server.diskMax}
          detail={diskDetail !== "—" ? diskDetail : undefined}
        />
      </div>

      <div className={`mt-auto grid grid-cols-2 gap-x-3 gap-y-2 border-t border-[var(--border-subtle)] bg-[var(--surface-elevated)]/40 px-4 py-3 text-xs ${expanded ? "" : "max-sm:hidden"}`}>
        <div className="flex justify-between gap-2">
          <span className="text-[var(--text-muted)]">{t("healthPage.ui.uptime")}</span>
          <span className="truncate font-medium text-[var(--text-secondary)]">{uptimeText(server, locale)}</span>
        </div>
        <div className="flex justify-between gap-2">
          <span className="text-[var(--text-muted)]">{t("vpsStatusPage.metric.load")}</span>
          <span className="font-mono tabular-nums text-[var(--text-secondary)]">
            {server.loadAvg1m !== undefined ? server.loadAvg1m.toFixed(2) : "—"}
          </span>
        </div>
        <div className="flex justify-between gap-2">
          <span className="text-[var(--text-muted)]">{t("vpsStatusPage.metric.netIn")}</span>
          <span className="font-mono tabular-nums text-[var(--text-secondary)]">
            {formatKibPerSecond(server.networkInKbps)}
          </span>
        </div>
        <div className="flex justify-between gap-2">
          <span className="text-[var(--text-muted)]">{t("vpsStatusPage.metric.netOut")}</span>
          <span className="font-mono tabular-nums text-[var(--text-secondary)]">
            {formatKibPerSecond(server.networkOutKbps)}
          </span>
        </div>
        <div className="col-span-2 flex justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
          <span className="text-[var(--text-muted)]">{t("vpsStatusPage.metric.monthTraffic")}</span>
          <span className="text-right font-mono tabular-nums text-[var(--text-secondary)]">
            <MonthTraffic server={server} locale={locale} t={t} />
          </span>
        </div>
      </div>

      {server.error ? (
        <p className="border-t border-[var(--danger-border)] bg-[var(--danger-bg)] px-4 py-2 text-xs text-[var(--danger)]">
          {nodeErrorText(server, t)}
        </p>
      ) : null}

      <div className="flex items-center justify-between border-t border-[var(--border-subtle)] px-4 py-2.5">
        <NodeSampleTiming server={server} locale={locale} t={t} />
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-label={`${expanded ? t("healthPage.ui.collapse") : t("healthPage.ui.trend")} · ${server.serverName}`}
          className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-full px-2 py-1 text-xs font-medium text-[var(--text-muted)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)] max-sm:aria-[expanded=false]:after:absolute max-sm:aria-[expanded=false]:after:inset-0"
        >
          {expanded ? t("healthPage.ui.collapse") : t("healthPage.ui.trend")}
          <IconChevronDown size={12} className={expanded ? "rotate-180 transition-transform" : "transition-transform"} />
        </button>
      </div>

      {expanded ? (
        <div className="border-t border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-3">
          {historyError ? (
            <Notice tone="danger" compact>{historyError}</Notice>
          ) : history ? (
            <div data-card className="p-2">
              <NodeTrend history={history} name={server.serverName} locale={locale} t={t} />
            </div>
          ) : (
            <div className="h-20 animate-pulse rounded-xl bg-[var(--surface)]" />
          )}
        </div>
      ) : null}
    </article>
  );
}
