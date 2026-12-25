/**
 * The name and the unit of what an alert rule measures, for every sentence that names a threshold or a measured
 * value: the messages a rule sends, the incident list, the dashboard and the rule's card. Client-safe.
 */
import { alertOperatorSign } from "./operator";
import { labelOr } from "@/lib/i18n/core";

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export type AlertMetricUnit = "percent" | "kbps" | "days" | null;

const UNITS: Record<string, AlertMetricUnit> = {
  cpu_usage: "percent",
  mem_usage: "percent",
  disk_usage: "percent",
  swap_usage: "percent",
  network_in: "kbps",
  network_out: "kbps",
  capacity_cpu_days: "days",
  capacity_mem_days: "days",
  capacity_disk_days: "days",
};

/** Null for a count without a unit (the load) and for a metric this list does not know. */
export function alertMetricUnit(metric: string): AlertMetricUnit {
  return UNITS[metric] ?? null;
}

/** A metric as the messages name it ("CPU 使用率"); one without a name is said as it is called. */
export function alertMetricName(metric: string, t: Translate): string {
  return labelOr(t, `backend.metric.${metric}`, metric.replaceAll("_", " "));
}

/** A threshold or a sample with at most one decimal and the metric's unit: "90.6%", "120 KB/s", "14 天". */
export function alertValueText(metric: string, value: number, t: Translate): string {
  const rounded = String(Math.round(value * 10) / 10);
  const unit = alertMetricUnit(metric);
  return unit ? t(`alertRulesPage.value.${unit}`, { value: rounded }) : rounded;
}

/** What a rule's test message names: the rule, what it measures and its threshold. */
export function alertRuleLines(rule: { name: string; metric: string; operator: string; threshold: number }, t: Translate): string[] {
  return [
    t("backend.alert.testContext.rule", { value: rule.name }),
    t("backend.alert.testContext.metric", { value: alertMetricName(rule.metric, t) }),
    t("backend.alert.testContext.threshold", { value: `${alertOperatorSign(rule.operator)} ${alertValueText(rule.metric, rule.threshold, t)}` }),
  ];
}
