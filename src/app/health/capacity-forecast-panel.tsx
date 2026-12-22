"use client";

/**
 * CapacityForecastPanel — fleet capacity prediction surface on /vps-status (under the node board).
 * Loads GET /api/health/capacity and lists the servers something is filling up on, worst first; the others are folded.
 */

import { useCallback, useState } from "react";

import { api } from "@/lib/http/api-client";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import { useI18n } from "@/lib/i18n/use-locale";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { StatusBadge, type StatusTone } from "@/components/status-badge";
import { Disclosure } from "@/components/ui/disclosure";
import { InlineLoading, Notice } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

type CapacityRisk = "ok" | "watch" | "warning" | "critical" | "insufficient_data";

type MetricForecast = {
  metric: "cpu" | "mem" | "disk";
  sampleCount: number;
  latest: number | null;
  slopePerDay: number | null;
  projected: number | null;
  horizonDays: number;
  daysUntil85: number | null;
  daysUntil95: number | null;
  risk: CapacityRisk;
  reason: string;
};

type ServerForecast = {
  serverId: string;
  serverName: string;
  host: string | null;
  overallRisk: CapacityRisk;
  metrics: MetricForecast[];
  sampleCount: number;
  latestSampleAt: string | null;
};

type CapacityPayload = {
  summary: {
    serverCount: number;
    forecastable: number;
    insufficientData: number;
    byRisk: Record<CapacityRisk, number>;
    worstRisk: CapacityRisk;
    horizonDays: number;
    windowHours: number;
    generatedAt: string;
  };
  servers: ServerForecast[];
};

/** Risk colours the figure, never the tile (docs/ui-system.md: cards stay neutral). */
const RISK_TEXT: Record<CapacityRisk, string> = {
  ok: "text-[var(--success)]",
  watch: "text-[var(--text-secondary)]",
  warning: "text-[var(--warning)]",
  critical: "text-[var(--danger)]",
  insufficient_data: "text-[var(--text-muted)]",
};

const RISK_BADGE_TONE: Record<CapacityRisk, StatusTone> = {
  ok: "success",
  watch: "neutral",
  warning: "warning",
  critical: "danger",
  insufficient_data: "neutral",
};

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** When the trend reaches 85 %, as the end of a sentence; empty when it does not within ten years. */
function until85(days: number | null, t: Translate): string {
  if (days === null || days >= 3650) return "";
  if (days === 0) return t("healthPage.capacity.over85");
  return t("healthPage.capacity.reaches85", { n: days < 1 ? 1 : Math.round(days) });
}

function metricLabel(metric: MetricForecast["metric"], t: Translate): string {
  if (metric === "cpu") return t("healthPage.capacity.metric.cpu");
  if (metric === "mem") return t("healthPage.capacity.metric.mem");
  return t("healthPage.capacity.metric.disk");
}

function riskLabel(risk: CapacityRisk, t: Translate): string {
  return t(`healthPage.capacity.risk.${risk}`);
}

/** Usage cannot exceed 100 %: a trend that extrapolates past it means "full". */
export function formatProjectedPercent(value: number): string {
  return value >= 100 ? "≥100%" : `${value.toFixed(1)}%`;
}

/** One server and where its figures are going: only what needs attention, or all three of a server that is fine. */
function ServerForecastRow({ server, t }: { server: ServerForecast; t: Translate }) {
  const risky = server.metrics.filter((metric) => metric.risk === "critical" || metric.risk === "warning" || metric.risk === "watch");
  return (
    <li className="grid gap-x-6 gap-y-2 py-3 sm:grid-cols-[minmax(0,16rem)_minmax(0,1fr)]">
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate text-sm font-medium text-[var(--text-primary)]" title={server.serverName}>{server.serverName}</div>
          {server.host ? <div className="truncate font-mono text-xs text-[var(--text-muted)]">{server.host}</div> : null}
        </div>
        <StatusBadge tone={RISK_BADGE_TONE[server.overallRisk]} size="sm" className="shrink-0">{riskLabel(server.overallRisk, t)}</StatusBadge>
      </div>
      <ul className="space-y-1 text-xs text-[var(--text-secondary)]">
        {(risky.length > 0 ? risky : server.metrics).map((metric) => (
          <li key={metric.metric} className="flex flex-wrap items-baseline gap-x-2 tabular-nums">
            <span className="w-8 text-[var(--text-muted)]">{metricLabel(metric.metric, t)}</span>
            <span className={cn("w-12 font-medium", RISK_TEXT[metric.risk])}>{metric.latest === null ? "—" : `${metric.latest.toFixed(1)}%`}</span>
            {metric.slopePerDay === null || metric.projected === null ? null : (
              <span>
                {[
                  t("healthPage.capacity.trend", { slope: `${metric.slopePerDay > 0 ? "+" : ""}${metric.slopePerDay.toFixed(2)}%`, days: metric.horizonDays, projected: formatProjectedPercent(metric.projected) }),
                  until85(metric.daysUntil85, t),
                ].filter(Boolean).join(t("healthPage.capacity.separator"))}
              </span>
            )}
          </li>
        ))}
      </ul>
    </li>
  );
}

export function CapacityForecastPanel() {
  const { t } = useI18n();
  const [horizonDays, setHorizonDays] = useState<number | null>(null);
  // A new horizon supersedes the previous read: its late answer never lands.
  const loadForecast = useCallback((signal: AbortSignal) => api.get<CapacityPayload>(
    `/api/health/capacity${horizonDays === null ? "" : `?horizonDays=${horizonDays}`}`, { signal },
  ), [horizonDays]);
  const forecast = useResourcePolling({
    fetcher: loadForecast,
    intervalSeconds: 0,
    getErrorMessage: (err) => getErrorMessage(err, t("healthPage.capacity.error")),
  });
  const loading = forecast.loading || forecast.refreshing;
  // A forecast that failed is not shown; a new read starts without the failure.
  const error = loading ? null : forecast.error;
  const data = forecast.error !== null && !loading ? null : forecast.data;
  const fills = (server: ServerForecast) => server.overallRisk !== "ok" && server.overallRisk !== "insufficient_data";
  const filling = data?.servers.filter(fills) ?? [];
  const others = data?.servers.filter((server) => !fills(server)) ?? [];

  return (
    <section
      data-card className="space-y-4 p-4"
      aria-label={t("healthPage.capacity.title")}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2 className="ui-title-section">
            {t("healthPage.capacity.title")}
          </h2>
          <p className="mt-1 text-xs text-[var(--text-secondary)]">
            {data
              ? t("healthPage.capacity.meta", { windowDays: Math.round(data.summary.windowHours / 24), insufficient: data.summary.insufficientData })
              : t("healthPage.capacity.description")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 whitespace-nowrap text-xs text-[var(--text-secondary)]">
            <span>{t("healthPage.capacity.horizon")}</span>
            <select
              className={cn(UI_INPUT, "w-auto text-xs")}
              value={horizonDays ?? data?.summary.horizonDays ?? ""}
              onChange={(e) => setHorizonDays(Number(e.target.value))}
              aria-label={t("healthPage.capacity.horizon")}
            >
              {Array.from(new Set([7, 14, 30, ...(data ? [data.summary.horizonDays] : [])])).sort((a,b) => a-b).map((days) => (
                <option key={days} value={days}>{t("healthPage.capacity.days", { n: days })}</option>
              ))}
            </select>
          </label>
          <ActionButton size="sm" variant="secondary"
            onClick={() => void forecast.refresh()}
            disabled={loading}>
            {loading ? t("healthPage.capacity.refreshing") : t("healthPage.capacity.refresh")}
          </ActionButton>
        </div>
      </div>

      {error ? (
        <Notice tone="danger">
          {error}
        </Notice>
      ) : null}

      {loading && !data ? (
        <InlineLoading label={t("healthPage.capacity.refreshing")} />
      ) : null}

      {data ? (
        <>
          <p className="text-sm text-[var(--text-secondary)]">
            {data.servers.length === 0 ? t("healthPage.capacity.empty") : t(filling.length > 0 ? "healthPage.capacity.filling" : "healthPage.capacity.allFine", { count: filling.length, days: data.summary.horizonDays })}
          </p>
          {filling.length > 0 ? (
            <ul className="divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
              {filling.map((server) => <ServerForecastRow key={server.serverId} server={server} t={t} />)}
            </ul>
          ) : null}
          {others.length > 0 ? (
            <Disclosure variant="inset" title={t("healthPage.capacity.others")} count={others.length}>
              <ul className="divide-y divide-[var(--border-subtle)]">{others.map((server) => <ServerForecastRow key={server.serverId} server={server} t={t} />)}</ul>
            </Disclosure>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
