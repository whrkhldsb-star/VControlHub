import { CronExpressionParser } from "cron-parser";

import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";

import type {
  MetricName,
  MetricTriggerConfig,
  Operator,
  TriggerConfig,
  TriggerType,
} from "./types";

/**
 * How late a Cron occurrence may still be caught up, by default. A playbook is a maintenance job: after a long
 * outage the 03:00 run of a restart or cleanup chain should not fire at noon when the platform comes back.
 */
export const DEFAULT_PLAYBOOK_CRON_GRACE_MS = 30 * 60_000;
const MIN_PLAYBOOK_CRON_GRACE_MS = 60_000;
const MAX_PLAYBOOK_CRON_GRACE_MS = 24 * 60 * 60_000;

/** The catch-up window, from `PLAYBOOK_CRON_GRACE_MINUTES` when it is a sane number of minutes. */
export function resolvePlaybookCronGraceMs(raw: string | undefined = process.env.PLAYBOOK_CRON_GRACE_MINUTES): number {
  const minutes = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) return DEFAULT_PLAYBOOK_CRON_GRACE_MS;
  return Math.min(MAX_PLAYBOOK_CRON_GRACE_MS, Math.max(MIN_PLAYBOOK_CRON_GRACE_MS, Math.round(minutes * 60_000)));
}

/** Whether an occurrence due at `dueAt` is too old at `now` to run as a catch-up. */
export function isStalePlaybookCronOccurrence(dueAt: Date, now: Date, graceMs: number = resolvePlaybookCronGraceMs()): boolean {
  return now.getTime() - dueAt.getTime() > graceMs;
}

export type MetricMatchStateEntry = {
  breached: boolean;
  sampleAt: string;
  value: number;
};

export type MetricMatchState = Record<string, MetricMatchStateEntry>;

/** Revision key for both valid and invalid expressions. Comparing one must not invoke the cron parser. */
export function cronExpressionKey(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

/**
 * Normalize and validate the product's documented five-field Cron format.
 * cron-parser also accepts six-field expressions, so field count is checked
 * explicitly before parsing.
 */
function parsePlaybookCron(raw: string, currentDate?: Date) {
  const expression = cronExpressionKey(raw);
  if (expression.split(" ").length !== 5) {
    throw new Error("Cron expression must have 5 fields (minute hour day month weekday)");
  }
  // cron-parser hashes this seed itself. An H field must pick the same value at validation and on every tick.
  const schedule = CronExpressionParser.parse(expression, { tz: APP_TIME_ZONE, hashSeed: expression, currentDate });
  return { expression, schedule };
}

export function normalizePlaybookCronExpression(raw: string): string {
  return parsePlaybookCron(raw).expression;
}

export function isValidPlaybookCronExpression(raw: string): boolean {
  try {
    normalizePlaybookCronExpression(raw);
    return true;
  } catch {
    return false;
  }
}

export function computeNextPlaybookCronRun(
  expression: string,
  from: Date = new Date(),
): Date {
  return parsePlaybookCron(expression, from).schedule.next().toDate();
}

/** The marker is not part of the editable trigger schema. Legacy JSON can hold arbitrary values here. */
export type StoredCronTriggerConfig = { expression: string; parkedCronExpression?: unknown };

export function isCronTriggerConfig(value: unknown): value is StoredCronTriggerConfig {
  return Boolean(
    value
      && typeof value === "object"
      && !Array.isArray(value)
      && typeof (value as { expression?: unknown }).expression === "string",
  );
}

export function isParkedCronRevision(config: StoredCronTriggerConfig): boolean {
  return typeof config.parkedCronExpression === "string" && config.parkedCronExpression === cronExpressionKey(config.expression);
}

export function isMetricTriggerConfig(value: unknown): value is MetricTriggerConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const config = value as Partial<MetricTriggerConfig>;
  return (
    (config.metric === "cpu_usage" || config.metric === "mem_usage" || config.metric === "disk_usage")
    && (config.operator === "gt" || config.operator === "gte" || config.operator === "lt" || config.operator === "lte" || config.operator === "eq")
    && typeof config.threshold === "number"
    && Number.isFinite(config.threshold)
  );
}

export function assertValidPlaybookTriggerConfig(
  triggerType: TriggerType,
  triggerConfig: TriggerConfig | unknown,
): void {
  // A manual playbook runs only when started: there is no schedule or threshold to validate.
  if (triggerType === "manual") return;
  if (triggerType === "cron") {
    if (!isCronTriggerConfig(triggerConfig)) {
      throw new Error("Cron trigger requires the expression field");
    }
    normalizePlaybookCronExpression(triggerConfig.expression);
    return;
  }
  if (!isMetricTriggerConfig(triggerConfig)) {
    throw new Error("Metric trigger requires metric / operator / threshold fields");
  }
}

export function metricValueForTrigger(
  metric: MetricName,
  reading: { cpu?: number; mem?: number; diskMax?: number },
): number | undefined {
  if (metric === "cpu_usage") return reading.cpu;
  if (metric === "mem_usage") return reading.mem;
  return reading.diskMax;
}

export function metricMatchesThreshold(value: number, operator: Operator, threshold: number): boolean {
  switch (operator) {
    case "gt": return value > threshold;
    case "gte": return value >= threshold;
    case "lt": return value < threshold;
    case "lte": return value <= threshold;
    case "eq": return value === threshold;
  }
}

/**
 * Drop an edge-state entry once its last sample is this old. The map is keyed by
 * serverId and only ever written for servers that appear in a fresh reading, so
 * a server removed from the fleet leaves its key behind forever — the column
 * grows without bound and a re-added server would be compared against a
 * long-dead `breached` flag, suppressing the alert it should fire.
 *
 * A week is far longer than any real sampling gap, so a live server is never
 * pruned; a gap that long means the previous edge is not worth trusting anyway.
 */
export const METRIC_MATCH_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function parseMetricMatchState(raw: unknown, now: Date = new Date()): MetricMatchState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const state: MetricMatchState = {};
  const cutoff = now.getTime() - METRIC_MATCH_STATE_TTL_MS;
  for (const [serverId, candidate] of Object.entries(raw as Record<string, unknown>)) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const entry = candidate as Partial<MetricMatchStateEntry>;
    if (
      typeof entry.breached !== "boolean"
      || typeof entry.sampleAt !== "string"
      || typeof entry.value !== "number"
      || !Number.isFinite(entry.value)
      || !Number.isFinite(Date.parse(entry.sampleAt))
    ) {
      continue;
    }
    if (Date.parse(entry.sampleAt) < cutoff) continue;
    state[serverId] = {
      breached: entry.breached,
      sampleAt: new Date(entry.sampleAt).toISOString(),
      value: entry.value,
    };
  }
  return state;
}
