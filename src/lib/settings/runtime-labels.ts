import type { TFn } from "@/lib/i18n/core";
import type { RuntimeSettingKey, RUNTIME_SETTING_DEFINITIONS } from "./runtime-definitions";
import type { RuntimeSettingSourceDto, RuntimeSettingSummaryDto } from "./runtime-dto";

const sources: Record<RuntimeSettingSourceDto, string> = {
  database: "settingsClient.runtime.source.database",
  environment: "settingsClient.runtime.source.environment",
  default: "settingsClient.runtime.source.default",
  "invalid-database": "settingsClient.runtime.source.invalid",
};

type RuntimeUnit = (typeof RUNTIME_SETTING_DEFINITIONS)[RuntimeSettingKey]["unit"];
const units: Record<RuntimeUnit, string> = {
  attempts: "settingsClient.runtime.unit.attempts",
  bytes: "settingsClient.runtime.unit.bytes",
  days: "settingsClient.runtime.unit.days",
  hours: "settingsClient.runtime.unit.hours",
  items: "settingsClient.runtime.unit.items",
  minutes: "settingsClient.runtime.unit.minutes",
  ms: "settingsClient.runtime.unit.ms",
  seconds: "settingsClient.runtime.unit.seconds",
  times: "settingsClient.runtime.unit.times",
  versions: "settingsClient.runtime.unit.versions",
};

export function runtimeSummaryLabels(summary: RuntimeSettingSummaryDto, t: TFn) {
  const unitKey = Object.hasOwn(units, summary.unit) ? units[summary.unit as RuntimeUnit] : null;
  return {
    unit: unitKey ? t(unitKey, { count: summary.value }) : summary.unit,
    rangeUnit: unitKey ? t(unitKey, { count: summary.max }) : summary.unit,
    source: t(sources[summary.source]),
    applies: t(summary.applies),
  };
}
