import { apiCopy } from "@/lib/i18n/api-copy";
import { ValidationError } from "@/lib/errors";
import { RUNTIME_SETTING_DEFINITIONS, type RuntimeSettingKey } from "./runtime-definitions";
import type { RuntimeSettingSourceDto, RuntimeSettingSummaryDto } from "./runtime-dto";

export function normalizeRuntimeSettingValue(key: RuntimeSettingKey, value: string | number | undefined | null): string {
  const definition = RUNTIME_SETTING_DEFINITIONS[key];
  // A cleared box means "the default" (the form says so): Number("") is 0, which for a retention such as the audit
  // log's meant "keep everything for ever".
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    return String(definition.defaultValue);
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new ValidationError(apiCopy("apiCopy.must.be.a.number.ab7c6a3d", { v0: String(definition.label) }));
  }
  const integer = Math.trunc(parsed);
  if (integer < definition.min || integer > definition.max) {
    throw new ValidationError(apiCopy("apiCopy.must.be.between.and.a3120c5a", { v0: String(definition.label), v1: String(definition.min), v2: String(definition.max), v3: String(definition.unit) }));
  }
  return String(integer);
}

/**
 * An env override counts when it is a positive number (it is clamped to the
 * key's range afterwards, like a persisted value); 0 counts only for keys
 * whose minimum is 0, such as "0 keeps every row".
 */
function envNumberOverride(envName: string, min: number): number | null {
  const envValue = process.env[envName];
  if (envValue === undefined || envValue.trim() === "") return null;
  const raw = Number(envValue);
  if (!Number.isFinite(raw)) return null;
  return raw > 0 || (raw === 0 && min === 0) ? raw : null;
}

function readEnvNumber(envName: string, fallback: number, min: number): number {
  return envNumberOverride(envName, min) ?? fallback;
}

export function hasEnvOverride(envName: string, min: number): boolean {
  return envNumberOverride(envName, min) !== null;
}

function runtimeSettingSourceLabel(source: RuntimeSettingSourceDto) {
  switch (source) {
    case "database":
      return "Database setting";
    case "environment":
      return "Environment variable";
    case "invalid-database":
      return "Database value invalid, fell back";
    default:
      return "System default";
  }
}

function runtimeSettingRequiresRestart(applies: string) {
  return applies.includes("Requires");
}

export function getRuntimeSettingFallback(key: RuntimeSettingKey): number {
  const definition = RUNTIME_SETTING_DEFINITIONS[key];
  const raw = readEnvNumber(definition.env, definition.defaultValue, definition.min);
  // Apply the same truncation and range check the database path gets from
  // `normalizeRuntimeSettingValue`. An env override was previously accepted
  // verbatim as long as it was positive, so `AI_PROVIDER_LIST_LIMIT=50.5`
  // reached a Prisma `take` (which rejects a fractional row count) and a value
  // above `definition.max` bypassed the limit the settings UI enforces.
  // Every definition's `defaultValue` is inside its own range, so this is a
  // no-op when no env override is set.
  return Math.min(Math.max(Math.trunc(raw), definition.min), definition.max);
}

export function resolveRuntimeSettingSummary(key: RuntimeSettingKey, persistedValue?: string | null): RuntimeSettingSummaryDto {
  const definition = RUNTIME_SETTING_DEFINITIONS[key];
  const fallback = getRuntimeSettingFallback(key);
  let source: RuntimeSettingSourceDto = hasEnvOverride(definition.env, definition.min) ? "environment" : "default";
  let value = fallback;

  if (persistedValue) {
    try {
      value = Number(normalizeRuntimeSettingValue(key, persistedValue));
      source = "database";
    } catch {
      // Persisted value is not parseable as a number — fall back to the default.
      value = fallback;
      source = "invalid-database";
    }
  }

  return {
    key,
    label: definition.label,
    unit: definition.unit,
    env: definition.env,
    value,
    defaultValue: definition.defaultValue,
    min: definition.min,
    max: definition.max,
    source,
    sourceLabel: runtimeSettingSourceLabel(source),
    applies: definition.applies,
    requiresRestart: runtimeSettingRequiresRestart(definition.applies),
  };
}

export function runtimeSettingNumberFrom(key: RuntimeSettingKey, raw: string | undefined): number {
  if (!raw) return getRuntimeSettingFallback(key);
  try {
    const parsed = Number(normalizeRuntimeSettingValue(key, raw));
    return Number.isFinite(parsed) ? parsed : getRuntimeSettingFallback(key);
  } catch {
    return getRuntimeSettingFallback(key);
  }
}
