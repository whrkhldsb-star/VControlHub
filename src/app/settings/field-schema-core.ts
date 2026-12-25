import type { NotificationTestChannel } from "@/lib/settings/channel-values";
import { isPlatformLogoUrl } from "@/lib/settings/field-predicates";
import { RUNTIME_SETTING_DEFINITIONS, type RuntimeSettingKey } from "@/lib/settings/runtime-definitions";
import type { Tone } from "@/lib/ui/classes";

/**
 * Settings schema — declarative, i18n-keyed.
 *
 * All user-facing strings (titles, descriptions, labels, helpers,
 * placeholders, badges, save messages, notice banners, select option
 * labels, validate error keys) are stored as i18n dictionary keys.
 * The rendering layer resolves them via t(key) / t(key, params).
 *
 * Adding a new setting:
 *   1. Add the key with its default and rule to settings/schema (a number: to settings/runtime-definitions)
 *   2. Add a FieldDef to the appropriate section's fields[] (a number: runtimeNumber("the.key"))
 *   3. Add the i18n keys to src/lib/i18n/dictionaries/settings-page.ts
 *   4. (Optional) For a new section, add a SectionDef to SETTINGS_SCHEMA
 *
 * Rendering order constraint: settings-client.test.tsx asserts save-button
 * order [0] platform / [1] password / [2] runtime / [3] smtp.
 */

export type FieldType = "text" | "number" | "password" | "select" | "switch" | "textarea" | "navigation";

export type SelectOption = {
  value: string;
  labelKey: string;
  /** Kept for backward compatibility: only shown when the setting currently holds this value. */
  legacy?: boolean;
};

export type FieldRiskLevel = "low" | "medium" | "high";

export type FieldValidationError = {
  key: string;
  params?: Record<string, string | number>;
};

export type FieldDef = {
  key: string;
  labelKey: string;
  type: FieldType;
  placeholderKey?: string;
  defaultValue?: string;
  autoComplete?: string;
  options?: SelectOption[];
  helperTextKey?: string | ((settings: Record<string, string>) => string | undefined);
  min?: number;
  max?: number;
  validate?: (value: string, settings: Record<string, string>) => FieldValidationError | null;
  disabled?: (settings: Record<string, string>) => boolean;
  runtimeSummaryKey?: string;
  riskLevel?: FieldRiskLevel;
  rollbackable?: boolean;
};


export type SectionDef = {
  id: string;
  titleKey: string;
  descriptionKey: string | ((settings: Record<string, string>) => string);
  badgeKey?: string | ((settings: Record<string, string>) => string);
  /** A badge says a state (on, off, a mode) beside the title; a section without one has none. */
  badgeTone?: Tone | ((settings: Record<string, string>) => Tone);
  asForm?: boolean;
  noticeBannerKey?: string;
  saveMessageKey: string;
  fields: FieldDef[];
  /** The section is on or off as a whole: its switch stands in the card header, and an off section shows only that. */
  headerSwitchKey?: string;
  /** The section can send a test message with the values on the page. */
  testChannel?: NotificationTestChannel;
};

/* ── Validate helpers ────────────────────────────────────── */

export function parseInteger(value: string, min: number, max: number): FieldValidationError | null {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return { key: "settingsClient.validate.parseInteger.notNumber" };
  const integer = Math.trunc(parsed);
  if (integer < min || integer > max) return { key: "settingsClient.validate.parseInteger.outOfRange", params: { min, max } };
  return null;
}

export { isSettingsEmail as isValidEmail } from "@/lib/settings/field-predicates";

export const validateLogoUrl = (value: string): FieldValidationError | null =>
  isPlatformLogoUrl(value.trim()) ? null : { key: "settingsClient.validate.logoUrl.invalid" };

/* ── Factory ─────────────────────────────────────────────── */

export function numberField(key: string, { defaultValue, min, max }: { defaultValue: number; min: number; max: number }, riskLevel: FieldRiskLevel): FieldDef {
  return {
    key,
    labelKey: `settingsClient.field.${key}.label`,
    helperTextKey: `settingsClient.field.${key}.helper`,
    type: "number",
    defaultValue: String(defaultValue),
    min,
    max,
    validate: (value) => parseInteger(value, min, max),
    riskLevel,
  };
}

/** A number of the runtime registry, which holds its default and limits. */
export function runtimeNumber(key: RuntimeSettingKey, riskLevel: FieldRiskLevel = "medium"): FieldDef {
  return numberField(key, RUNTIME_SETTING_DEFINITIONS[key], riskLevel);
}

/* ── Schema ──────────────────────────────────────────────── */

/** View metadata supplied by the settings shell. It is never a schema/save key. */
export const AI_POLICY_EDITABLE = "$ui.aiPolicyEditable";

export const isSmtpDisabled = (s: Record<string, string>) => s["smtp.enabled"] !== "true";
export const isTelegramDisabled = (s: Record<string, string>) => s["telegram.enabled"] !== "true";
