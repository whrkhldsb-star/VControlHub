/**
 * Ratchet semantics for `npm run arch:check`: compare measured metrics with the
 * checked-in baseline. A metric may only go down, and every step down must be
 * recorded in the baseline, so the next regression is caught immediately.
 *
 * Gates:
 *   - "total":  only the value is gated; items are a diagnostic breakdown
 *               (code may move between files freely).
 *   - "set":    the value is gated and every item must already be in the baseline.
 *   - "capped": like "set", and each item's number (LOC, comment lines, edges)
 *               may not exceed its baseline number. For size.oversizedFiles the
 *               budget is oversized LOC, not file count: one file can become two.
 */
export type Gate = "total" | "set" | "capped";

export type Metric = BaselineMetric & {
  id: string;
  /** Informational output for --verbose, excluded from the baseline and comparisons. */
  diagnostics?: string[];
  /** Said by every run, also one that passes. */
  warnings?: string[];
};

export type BaselineMetric = { title: string; gate: Gate; value: number; items: Record<string, number> };

export type Baseline = { $comment: string; metrics: Record<string, BaselineMetric> };

export type Delta = { metric: string; message: string };

export type Comparison = { regressions: Delta[]; improvements: Delta[]; unbaselined: string[] };

export const BASELINE_COMMENT =
  "Architecture ratchet baseline. Numbers may only go down. After an improvement run `npm run arch:check:baseline` " +
  "and commit this file with the change. Never raise a number without owner sign-off (see AGENTS.md).";

const MAX_DIAGNOSTICS = 10;
const OVERSIZED = "size.oversizedFiles";

function budget(metric: BaselineMetric, id: string): number {
  return id === OVERSIZED ? Object.values(metric.items).reduce((total, loc) => total + loc, 0) : metric.value;
}

function sortedItems(items: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(items).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function toBaseline(metrics: readonly Metric[]): Baseline {
  return {
    $comment: BASELINE_COMMENT,
    metrics: Object.fromEntries(
      metrics.map((metric) => [metric.id, { title: metric.title, gate: metric.gate, value: metric.value, items: sortedItems(metric.items) }]),
    ),
  };
}

/** Per-item growth of a "total" metric, to point at the files behind a regression. */
function growth(current: Record<string, number>, baseline: Record<string, number>): string[] {
  return Object.entries(current)
    .map(([item, value]) => [item, value - (baseline[item] ?? 0)] as const)
    .filter(([, delta]) => delta > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_DIAGNOSTICS)
    .map(([item, delta]) => `${item} (+${delta})`);
}

export function compareToBaseline(metrics: readonly Metric[], baseline: Baseline): Comparison {
  const comparison: Comparison = { regressions: [], improvements: [], unbaselined: [] };
  const regress = (metric: string, message: string) => comparison.regressions.push({ metric, message });
  const improve = (metric: string, message: string) => comparison.improvements.push({ metric, message });
  for (const metric of metrics) {
    const base = baseline.metrics[metric.id];
    if (!base) {
      comparison.unbaselined.push(metric.id);
      continue;
    }
    const current = budget(metric, metric.id);
    const previous = budget(base, metric.id);
    const label = metric.id === OVERSIZED ? "total oversized LOC" : metric.title;
    if (current > previous) {
      const where = metric.gate === "total" ? growth(metric.items, base.items) : [];
      regress(metric.id, `${label}: ${previous} -> ${current}${where.length ? ` (grew: ${where.join(", ")})` : ""}`);
    } else if (current < previous) {
      improve(metric.id, `${label}: ${previous} -> ${current}`);
    }
    if (metric.gate === "total") continue;
    for (const [item, value] of Object.entries(metric.items)) {
      const cap = base.items[item];
      if (cap === undefined) {
        // Spend released LOC only once, across the entire split. Existing paths
        // still have individual caps, even if another file disappeared entirely.
        if (metric.id === OVERSIZED && current < previous) continue;
        regress(metric.id, `new: ${item}${metric.gate === "capped" ? ` (${value})` : ""}`);
      } else if (metric.gate === "capped" && value > cap) regress(metric.id, `${item}: ${cap} -> ${value}`);
      else if (metric.gate === "capped" && value < cap) improve(metric.id, `${item}: ${cap} -> ${value}`);
    }
    for (const item of Object.keys(base.items)) {
      if (!(item in metric.items)) improve(metric.id, `gone: ${item}`);
    }
  }
  return comparison;
}

export function formatTable(metrics: readonly Metric[], baseline: Baseline | null): string[] {
  const width = Math.max(...metrics.map((metric) => metric.id.length));
  const lines = [`  ${"metric".padEnd(width)}  baseline  current  description`];
  for (const metric of metrics) {
    const base = baseline?.metrics[metric.id];
    const current = budget(metric, metric.id);
    const previous = base && budget(base, metric.id);
    const marker = previous === undefined ? "?" : current > previous ? "+" : current < previous ? "-" : " ";
    const loc = metric.id === OVERSIZED ? `; oversized LOC: ${previous ?? "-"} -> ${current}` : "";
    lines.push(
      `${marker} ${metric.id.padEnd(width)}  ${String(base?.value ?? "-").padStart(8)}  ${String(metric.value).padStart(7)}  ${metric.title}${loc}`,
    );
  }
  return lines;
}
