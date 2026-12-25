"use client";

/** A node of the status board as a card; its trend opens in a dialog loaded on demand. */
import Link from "next/link";
import { memo, useCallback, useState } from "react";

import { TrendingUp } from "@/components/icons";
import { IconButton } from "@/components/ui-primitives";
import { formatDuration, formatIecBytes, formatLatency } from "@/lib/public-status/format";
import type { PublicNode } from "@/lib/public-status/types";
import { cn } from "@/lib/ui/cn";
import { CountryFlag } from "@/components/public-status/country-flag";
import { ExpiryBadge, OsMark, PriceBadge, StatusDot, TagChip, UsageMeter } from "./board-visuals";
import { NodeFreshness, StatusPill } from "./public-board-parts";

import { nodeQuotaPercent, offlineText, quotaModeLabel, Rates, Row, systemLine, usedOfTotal, Volumes, type Locale, type T } from "./board-nodes";
import { TrendDialog } from "./board-node-trend-dialog";

/* ── Card ───────────────────────────────────────────────────────────────── */

export const NodeCard = memo(function NodeCard({ node, nowMs, locale, t, linkSuffix = "", preview = false }: { node: PublicNode; nowMs: number; locale: Locale; t: T; linkSuffix?: string; preview?: boolean }) {
  const m = node.metrics;
  const [trendOpen, setTrendOpen] = useState(false);
  const closeTrend = useCallback(() => setTrendOpen(false), []);
  const notice = offlineText(node, t);
  const down = node.status === "offline";
  const system = systemLine(node, t);
  const quota = m.traffic?.quota ?? null;
  const quotaPercent = nodeQuotaPercent(node);
  const hasMeters = Boolean(m.cpu || m.memory || m.disk);
  const price = node.billing?.monthlyPrice !== null && node.billing?.monthlyPrice !== undefined && node.billing.currency ? node.billing : null;
  const badges = Boolean(price || node.billing?.expiresAt || node.tags.length);
  const canTrend = Boolean(m.cpu || m.memory || m.latency);
  return (
    <article
      data-card
      data-public-node={node.id}
      data-status={node.status}
      className={cn(
        "relative flex min-w-0 flex-col gap-3 transition-[box-shadow,border-color] duration-200 hover:border-[var(--border-strong)] hover:shadow-[var(--shadow-md)] motion-reduce:transition-none",
        down && "opacity-75",
      )}
    >
      <header className="flex min-w-0 items-start gap-2.5">
        {node.countryCode ? <CountryFlag code={node.countryCode} locale={locale} className="mt-0.5 text-2xl" /> : null}
        <div className="min-w-0 flex-1">
          <h3 className="ui-title-group flex min-w-0 items-center gap-1.5">
            <StatusDot status={node.status} label={t(`publicStatus.status.${node.status}`)} decorative />
            {/* The name's link covers the card, so the whole card opens the details. */}
            <Link href={`/status/nodes/${node.id}${linkSuffix}`} prefetch={false} className="truncate after:absolute after:inset-0 after:rounded-[inherit] hover:underline focus-visible:underline">
              {node.name}
            </Link>
          </h3>
          <p className="mt-0.5 truncate text-xs text-[var(--text-muted)]">
            {[node.region, node.group].filter(Boolean).join(" · ") || " "}
          </p>
        </div>
        <div className="relative z-[1] flex shrink-0 items-center gap-1">
          {canTrend ? (
            <IconButton label={t("publicStatus.trend.open", { name: node.name })} className="h-8 w-8" onClick={() => setTrendOpen(true)}>
              <TrendingUp size={16} />
            </IconButton>
          ) : null}
          <StatusPill status={node.status} t={t} />
        </div>
      </header>

      {badges ? (
        <div className="-mt-1 flex flex-wrap items-center gap-1">
          {price ? <PriceBadge amount={price.monthlyPrice!} currency={price.currency!} t={t} /> : null}
          {node.billing?.expiresAt ? <ExpiryBadge expiresAt={node.billing.expiresAt} nowMs={nowMs} t={t} /> : null}
          {node.tags.length ? (
            <ul className="flex flex-wrap gap-1" aria-label={t("publicStatus.node.tags")}>
              {node.tags.map((tag) => <li key={tag} className="flex"><TagChip tag={tag} /></li>)}
            </ul>
          ) : null}
        </div>
      ) : null}

      <div className="border-t border-[var(--border-subtle)]" aria-hidden />

      {notice ? <p className="text-xs text-[var(--text-secondary)]">{notice}</p> : null}

      {system ? (
        <p className="flex min-w-0 items-center justify-between gap-3 text-xs">
          <span className="shrink-0 text-[var(--text-muted)]">{t("publicStatus.system.title")}</span>
          <span className="flex min-w-0 items-center gap-1.5 text-[var(--text-primary)]" title={node.system?.cpuModel ?? undefined}>
            {node.system?.os ? <OsMark os={node.system.os} size="sm" /> : null}
            <span className="truncate">{system}</span>
          </span>
        </p>
      ) : null}

      {hasMeters ? (
        <div className={cn("grid grid-cols-3 gap-3 sm:grid-cols-1 sm:gap-2.5", node.metricsStale && "opacity-70")}>
          {m.cpu ? (
            <UsageMeter
              label={t("publicStatus.metric.cpu")}
              value={m.cpu.usage}
              detail={m.cpu.cores ? <span className="max-sm:hidden">{t("publicStatus.metric.cores", { count: m.cpu.cores })}</span> : undefined}
            />
          ) : null}
          {m.memory ? (
            <UsageMeter label={t("publicStatus.metric.memory")} value={m.memory.usage} detail={<span className="max-sm:hidden">{usedOfTotal(m.memory.usedBytes, m.memory.totalBytes)}</span>} />
          ) : null}
          {m.disk ? (
            <UsageMeter label={t("publicStatus.metric.disk")} value={m.disk.usage} detail={<span className="max-sm:hidden">{usedOfTotal(m.disk.usedBytes, m.disk.totalBytes)}</span>} />
          ) : null}
        </div>
      ) : null}

      {m.traffic && quota ? (
        <div>
          <UsageMeter
            overflow
            label={t("publicStatus.quota.label")}
            value={quotaPercent}
            detail={`${formatIecBytes(quota.limitBytes)} · ${quotaModeLabel(quota.mode, t)}`}
          />
          <p className="mt-0.5 text-right font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
            <Volumes rx={m.traffic.periodRxBytes} tx={m.traffic.periodTxBytes} t={t} />
          </p>
        </div>
      ) : null}

      <dl className="flex flex-col gap-1.5">
        {m.network ? (
          <Row label={t("publicStatus.metric.rate")}>
            <Rates rx={m.network.rxBytesPerSecond} tx={m.network.txBytesPerSecond} t={t} />
          </Row>
        ) : null}
        {m.traffic && !quota ? (
          <Row label={t("publicStatus.metric.monthTraffic")}>
            <Volumes rx={m.traffic.periodRxBytes} tx={m.traffic.periodTxBytes} t={t} />
          </Row>
        ) : null}
        {m.uptime ? <Row label={t("publicStatus.metric.uptime")}>{down ? "—" : formatDuration(m.uptime.seconds, locale)}</Row> : null}
        {m.load ? (
          <Row label={t("publicStatus.metric.load")} title={[m.load.load1, m.load.load5, m.load.load15].map((value) => (value === null ? "—" : value.toFixed(2))).join(" / ")}>
            {m.load.load1 === null ? "—" : m.load.load1.toFixed(2)}
          </Row>
        ) : null}
        {m.latency ? (
          <Row label={t("publicStatus.metric.tcpLatency")}>
            {m.latency.ok === false ? <span className="text-[var(--danger)]">{t("publicStatus.latency.failed")}</span> : formatLatency(m.latency.ms)}
          </Row>
        ) : null}
        {m.connections ? (
          <Row label={t("publicStatus.metric.connections")} title={t("publicStatus.metric.processesTitle", { count: m.connections.processes ?? "—" })}>
            {t("publicStatus.metric.tcpUdp", { tcp: m.connections.tcp ?? "—", udp: m.connections.udp ?? "—" })}
          </Row>
        ) : null}
      </dl>

      {node.note ? <p className="whitespace-pre-line text-xs text-[var(--text-secondary)]">{node.note}</p> : null}
      <footer className="mt-auto border-t border-[var(--border-subtle)] pt-2 text-[11px] text-[var(--text-muted)]">
        <NodeFreshness node={node} nowMs={nowMs} locale={locale} t={t} />
      </footer>
      {trendOpen ? <TrendDialog node={node} linkSuffix={linkSuffix} preview={preview} locale={locale} t={t} onClose={closeTrend} /> : null}
    </article>
  );
});
