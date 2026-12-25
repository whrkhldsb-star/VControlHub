"use client";

import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";
import Link from "next/link";
import { Dialog } from "@/components/ui/dialog";
import { api } from "@/lib/http/api-client";
import { formatLatency } from "@/lib/public-status/format";
import type { PublicHistoryResponse, PublicNode } from "@/lib/public-status/types";
import { CountryFlag } from "./board-visuals";
import { TimeSeriesChart } from "@/components/charts/time-series-chart";
import { useApiResource } from "@/lib/hooks/use-api-resource";

import { type Locale, type T } from "./board-nodes";

/* ── Trend dialog (24 h CPU, memory and latency), loaded on demand ─────── */

export function TrendDialog({ node, linkSuffix, preview, locale, t, onClose }: { node: PublicNode; linkSuffix: string; preview: boolean; locale: Locale; t: T; onClose: () => void }) {
  const history = useApiResource<PublicHistoryResponse>({
    key: JSON.stringify([node.id, preview]),
    fetcher: (signal) => {
      const params = new URLSearchParams({ range: "24h" });
      if (preview) params.set("preview", "1");
      return api.get<PublicHistoryResponse>(`/api/status/nodes/${node.id}/history?${params}`, { signal, cache: "no-store" });
    },
  });
  const { data } = history;
  const failed = history.error !== null;
  const from = data ? Date.parse(data.from) : 0;
  const to = data ? Date.parse(data.to) : 0;
  const formatX = (time: number) =>
    new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-GB", { hour: "2-digit", minute: "2-digit", timeZone: APP_TIME_ZONE }).format(time);
  const resources = data?.resources ?? null;
  const cpuPoints = resources?.map((point) => ({ t: Date.parse(point.t), v: point.cpu ?? null })) ?? [];
  const memoryPoints = resources?.map((point) => ({ t: Date.parse(point.t), v: point.memory ?? null })) ?? [];
  const hasCpu = resources?.some((point) => point.cpu !== undefined) ?? false;
  const hasMemory = resources?.some((point) => point.memory !== undefined) ?? false;
  const latency = data?.latency ?? null;
  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      placement="sheet"
      eyebrow={t("publicStatus.trend.subtitle")}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <CountryFlag code={node.countryCode} locale={locale} />
          <span className="truncate">{node.name}</span>
        </span>
      }
      closeLabel={t("publicStatus.trend.close")}
      footer={
        <Link href={`/status/nodes/${node.id}${linkSuffix}`} className="text-sm text-[var(--board-accent,var(--accent))] hover:underline">
          {t("publicStatus.trend.details")}
        </Link>
      }
    >
      {failed ? (
        <p role="alert" className="text-sm text-[var(--warning)]">{t("publicStatus.history.failed")}</p>
      ) : !data ? (
        <p className="text-sm text-[var(--text-muted)]" role="status">{t("publicStatus.history.loading")}</p>
      ) : (
        <div className="grid gap-4">
          {hasCpu || hasMemory ? (
            <div>
              <p className="mb-1 text-xs font-medium text-[var(--text-secondary)]">{t("publicStatus.trend.load")}</p>
              <TimeSeriesChart
                ariaLabel={t("publicStatus.trend.cpuChart")}
                from={from}
                to={to}
                yMax={100}
                height={140}
                series={[
                  ...(hasCpu ? [{ key: "cpu", label: t("publicStatus.metric.cpu"), color: "var(--chart-1)", points: cpuPoints }] : []),
                  ...(hasMemory ? [{ key: "memory", label: t("publicStatus.metric.memory"), color: "var(--chart-2)", points: memoryPoints }] : []),
                ]}
                formatY={(value) => `${Math.round(value)}%`}
                formatX={formatX}
                emptyLabel={t("publicStatus.history.empty")}
                tableLabel={t("publicStatus.history.table")}
                timeLabel={t("publicStatus.history.time")}
              />
            </div>
          ) : null}
          {latency ? (
            <div>
              <p className="mb-1 text-xs font-medium text-[var(--text-secondary)]">{t("publicStatus.history.latency")}</p>
              {latency.measured ? (
                <TimeSeriesChart
                  ariaLabel={t("publicStatus.trend.latencyChart")}
                  from={from}
                  to={to}
                  height={140}
                  series={[{ key: "latency", label: t("publicStatus.latency.avg"), color: "var(--chart-3)", points: latency.points.map((point) => ({ t: Date.parse(point.t), v: point.avg })) }]}
                  markers={latency.points.filter((point) => point.failed > 0).map((point) => ({ t: Date.parse(point.t), label: t("publicStatus.latency.failedCount", { count: point.failed }) }))}
                  markerLabel={t("publicStatus.latency.failedMarker")}
                  formatY={(value) => formatLatency(value)}
                  formatX={formatX}
                  emptyLabel={t("publicStatus.history.empty")}
                  tableLabel={t("publicStatus.history.table")}
                  timeLabel={t("publicStatus.history.time")}
                />
              ) : (
                <p className="text-xs text-[var(--text-muted)]">{t("publicStatus.history.latencyNotMeasured")}</p>
              )}
            </div>
          ) : null}
          {!resources && !latency ? <p className="text-sm text-[var(--text-muted)]">{t("publicStatus.history.empty")}</p> : null}
        </div>
      )}
    </Dialog>
  );
}
