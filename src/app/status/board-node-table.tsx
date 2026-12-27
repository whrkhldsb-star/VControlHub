"use client";

/** The status board's nodes as a table, with inline meters. */
import Link from "next/link";
import { memo } from "react";
import { formatAge, formatDuration, formatLatency, formatPercent } from "@/lib/public-status/format";
import type { PublicNode } from "@/lib/public-status/types";
import { CountryFlag } from "@/components/public-status/country-flag";
import { ServerNameHeader, ServerTableRegion } from "@/components/health/server-table";
import { ExpiryBadge, OsMark, UsageMeter } from "./board-visuals";
import { StatusPill } from "./public-board-parts";

import { nodeQuotaPercent, Rates, Volumes, type Locale, type T } from "./board-nodes";

/* ── Table ──────────────────────────────────────────────────────────────── */

function CellMeter({ value }: { value: number | null | undefined }) {
  return (
    <div className="ml-auto flex w-24 items-center gap-1.5">
      <div className="min-w-0 flex-1"><UsageMeter label="" value={value ?? null} compact /></div>
      <span className="w-9 shrink-0 text-right font-mono text-xs tabular-nums">{formatPercent(value)}</span>
    </div>
  );
}

// Changing the query and loading state should not rebuild the previous page's rows.
export const NodeTable = memo(function NodeTable({ nodes, nowMs, locale, t, metrics, linkSuffix = "" }: { nodes: PublicNode[]; nowMs: number; locale: Locale; t: T; metrics: string[]; linkSuffix?: string }) {
  const show = (key: string) => metrics.includes(key);
  const showBilling = show("billing") && nodes.some((node) => node.billing?.expiresAt);
  return (
    <ServerTableRegion label={t("publicStatus.table.caption")}>
      <table className="w-full min-w-[760px] text-left text-sm">
        <caption className="sr-only">{t("publicStatus.table.caption")}</caption>
        <thead className="bg-[var(--surface-subtle)] text-xs text-[var(--text-muted)]">
          <tr>
            <ServerNameHeader scope="col">{t("publicStatus.table.node")}</ServerNameHeader>
            <th scope="col" className="px-3 py-2 font-medium">{t("publicStatus.table.status")}</th>
            {show("cpu") ? <th scope="col" className="px-3 py-2 text-right font-medium">{t("publicStatus.metric.cpu")}</th> : null}
            {show("memory") ? <th scope="col" className="px-3 py-2 text-right font-medium">{t("publicStatus.metric.memory")}</th> : null}
            {show("disk") ? <th scope="col" className="px-3 py-2 text-right font-medium">{t("publicStatus.metric.disk")}</th> : null}
            {show("network") ? <th scope="col" className="px-3 py-2 text-right font-medium">{t("publicStatus.metric.rate")}</th> : null}
            {show("traffic") ? <th scope="col" className="px-3 py-2 text-right font-medium">{t("publicStatus.metric.monthTraffic")}</th> : null}
            {show("uptime") ? <th scope="col" className="px-3 py-2 text-right font-medium">{t("publicStatus.metric.uptime")}</th> : null}
            {show("latency") ? <th scope="col" className="px-3 py-2 text-right font-medium">{t("publicStatus.metric.tcpLatency")}</th> : null}
            {showBilling ? <th scope="col" className="px-3 py-2 text-right font-medium">{t("publicStatus.billing.expires")}</th> : null}
            <th scope="col" className="px-3 py-2 text-right font-medium">{t("publicStatus.table.sampled")}</th>
          </tr>
        </thead>
        <tbody>
          {nodes.map((node) => {
            const m = node.metrics;
            const quotaPercent = nodeQuotaPercent(node);
            return (
              <tr key={node.id} data-public-node={node.id} data-status={node.status} className="group/row border-t border-[var(--border-subtle)] transition-colors hover:bg-[var(--surface-hover)]">
                <ServerNameHeader scope="row">
                  <span className="flex min-w-0 items-center gap-2">
                    {node.countryCode ? <CountryFlag code={node.countryCode} locale={locale} className="text-base" /> : null}
                    <Link href={`/status/nodes/${node.id}${linkSuffix}`} prefetch={false} className="truncate hover:underline" title={node.name}>{node.name}</Link>
                  </span>
                  <span className="flex min-w-0 items-center gap-1.5 text-xs font-normal text-[var(--text-muted)]">
                    {node.system?.os ? <OsMark os={node.system.os} size="sm" /> : null}
                    <span className="truncate">{[node.region, node.group, node.system?.arch].filter(Boolean).join(" · ")}</span>
                  </span>
                </ServerNameHeader>
                <td className="whitespace-nowrap px-3 py-2"><StatusPill status={node.status} t={t} /></td>
                {show("cpu") ? <td className="px-3 py-2"><CellMeter value={m.cpu?.usage} /></td> : null}
                {show("memory") ? <td className="px-3 py-2"><CellMeter value={m.memory?.usage} /></td> : null}
                {show("disk") ? <td className="px-3 py-2"><CellMeter value={m.disk?.usage} /></td> : null}
                {show("network") ? (
                  <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-xs"><Rates rx={m.network?.rxBytesPerSecond} tx={m.network?.txBytesPerSecond} t={t} stacked /></td>
                ) : null}
                {show("traffic") ? (
                  <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-xs">
                    <Volumes rx={m.traffic?.periodRxBytes} tx={m.traffic?.periodTxBytes} t={t} stacked />
                    {quotaPercent !== null ? <span className="block text-[11px] text-[var(--text-muted)]">{t("publicStatus.quota.used", { percent: formatPercent(quotaPercent) })}</span> : null}
                  </td>
                ) : null}
                {show("uptime") ? (
                  <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-xs">{node.status === "offline" ? "—" : formatDuration(m.uptime?.seconds ?? null, locale)}</td>
                ) : null}
                {show("latency") ? (
                  <td className="px-3 py-2 text-right font-mono text-xs">{m.latency?.ok === false ? t("publicStatus.latency.failed") : formatLatency(m.latency?.ms)}</td>
                ) : null}
                {showBilling ? (
                  <td className="whitespace-nowrap px-3 py-2 text-right">{node.billing?.expiresAt ? <ExpiryBadge expiresAt={node.billing.expiresAt} nowMs={nowMs} t={t} /> : "—"}</td>
                ) : null}
                <td className={`whitespace-nowrap px-3 py-2 text-right text-xs ${node.metricsStale ? "text-[var(--warning)]" : "text-[var(--text-muted)]"}`}>
                  {node.metricsAt ? formatAge(node.metricsAt, nowMs, locale) : t("publicStatus.node.neverSampled")}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </ServerTableRegion>
  );
});
