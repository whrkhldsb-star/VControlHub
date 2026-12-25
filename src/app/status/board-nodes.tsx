"use client";

/**
 * Status board node views in Komari's style: dense cards with flag, OS,
 * colour-graded meters, price/expiry badges, a traffic quota bar and an
 * on-demand 24-hour trend; a table with inline meters; and the summary tiles
 * (live clock, online share, countries, traffic, live throughput) with a
 * per-visitor choice of which tiles to show.
 *
 * This module holds what they share: the words for a node's system, quota and
 * offline state, and the rows and up/down pairs they are laid out in. The card
 * (board-node-card), its trend dialog (board-node-trend-dialog), the table
 * (board-node-table) and the tiles (board-summary) each have their own module.
 */
import { type ReactNode } from "react";

import { ArrowDown, ArrowUp } from "@/components/icons";
import { quotaUsagePercent, type TrafficQuotaMode } from "@/lib/public-status/billing";
import { formatIecBytes, formatIecRate } from "@/lib/public-status/format";
import type { PublicBoardSummary, PublicNode } from "@/lib/public-status/types";

export type T = (key: string, vars?: Record<string, string | number>) => string;
export type Locale = "zh" | "en";

export function usedOfTotal(used: number | null | undefined, total: number | null | undefined) {
  if (total === null || total === undefined) return undefined;
  if (used === null || used === undefined) return formatIecBytes(total);
  return `${formatIecBytes(used)} / ${formatIecBytes(total)}`;
}

export function offlineText(node: PublicNode, t: T) {
  if (node.status === "offline") return t(node.offlineReason === "collect_failed" ? "publicStatus.offline.collectFailed" : "publicStatus.offline.unreachable");
  if (node.status === "stale") return t("publicStatus.node.staleHint");
  return null;
}

function virtualizationLabel(value: string | null | undefined, t: T): string | null {
  if (!value) return null;
  return value === "none" ? t("publicStatus.system.bareMetal") : value.toUpperCase();
}

/** "Ubuntu 24.04 · x86_64 · KVM"; null when nothing is known. */
export function systemLine(node: PublicNode, t: T): string | null {
  const system = node.system;
  if (!system) return null;
  const parts = [system.os, system.arch, virtualizationLabel(system.virtualization, t)].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

export function quotaModeLabel(mode: TrafficQuotaMode, t: T) {
  return t(`publicStatus.quota.mode.${mode}`);
}

/** Percent of the monthly allowance used, or null without a quota or counters. */
export function nodeQuotaPercent(node: PublicNode): number | null {
  const traffic = node.metrics.traffic;
  if (!traffic?.quota) return null;
  return quotaUsagePercent(traffic.quota.mode, traffic.periodRxBytes, traffic.periodTxBytes, traffic.quota.limitBytes);
}

export function Row({ label, children, title }: { label: string; children: ReactNode; title?: string }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-3">
      <dt className="shrink-0 text-xs text-[var(--text-muted)]">{label}</dt>
      <dd className="min-w-0 truncate text-right font-mono text-xs tabular-nums text-[var(--text-primary)]" title={title}>{children}</dd>
    </div>
  );
}

/**
 * A rate or byte count with its direction: an arrow icon, and the word for screen readers (the arrow characters
 * this replaced were read out as "downwards arrow").
 */
export function Direction({ dir, label, size = 12, children }: { dir: "down" | "up"; label: string; size?: number; children: ReactNode }) {
  const Icon = dir === "down" ? ArrowDown : ArrowUp;
  return (
    <span className="inline-flex items-center gap-0.5" title={label}>
      <Icon size={size} aria-hidden className="shrink-0" />
      <span className="sr-only">{label}</span>
      {children}
    </span>
  );
}

/** Down and up side by side, or one above the other where width is short. */
function Pair({ down, up, t, stacked = false }: { down: string; up: string; t: T; stacked?: boolean }) {
  const downPart = <Direction dir="down" label={t("publicStatus.metric.download")}>{down}</Direction>;
  const upPart = <Direction dir="up" label={t("publicStatus.metric.upload")}>{up}</Direction>;
  if (stacked) {
    // Each line follows the alignment of where it sits (right in the table, left in a summary tile).
    return (
      <span className="flex flex-col">
        <span>{downPart}</span>
        <span>{upPart}</span>
      </span>
    );
  }
  return (
    <>
      {downPart}{" "}
      {upPart}
    </>
  );
}

export function Rates({ rx, tx, t, stacked }: { rx: number | null | undefined; tx: number | null | undefined; t: T; stacked?: boolean }) {
  return <Pair down={formatIecRate(rx)} up={formatIecRate(tx)} t={t} stacked={stacked} />;
}

export function Volumes({ rx, tx, t, stacked }: { rx?: PublicBoardSummary["periodRxBytes"]; tx?: PublicBoardSummary["periodTxBytes"]; t: T; stacked?: boolean }) {
  return <Pair down={formatIecBytes(rx)} up={formatIecBytes(tx)} t={t} stacked={stacked} />;
}
