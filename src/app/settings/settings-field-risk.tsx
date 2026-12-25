"use client";

/**
 * Field-level risk chrome of the settings page: the risk mark next to a field's label and the
 * "restore default" button.
 */
import { ActionButton } from "@/components/action-button";
import { AlertTriangle, RotateCcw } from "@/components/icons";
import { useI18n } from "@/lib/i18n/use-locale";

import type { FieldDef } from "./field-schema";

/**
 * Risk mark for "medium" and "high"; nothing for "low" or no level, so most fields stay quiet.
 *
 * A small icon in the level's colour, without a box. Its name is read by screen readers only: as visible text
 * next to the field's label it would become part of that label's text.
 */
export function FieldRiskBadge({ level }: { level: "low" | "medium" | "high" | undefined }) {
  const { t } = useI18n();
  if (!level || level === "low") return null;
  const high = level === "high";
  const label = t(high ? "settingsClient.riskHigh" : "settingsClient.riskMedium");
  return (
    <span
      data-risk={level}
      title={t(high ? "settingsClient.riskHighDescription" : "settingsClient.riskMediumDescription")}
      aria-label={label}
      className={`inline-flex shrink-0 items-center ${high ? "text-[var(--danger)]" : "text-[var(--warning)]"}`}
    >
      <AlertTriangle size={12} aria-hidden />
      <span className="sr-only">{label}</span>
    </span>
  );
}

/**
 * Puts a field back to its default. Offered only when that would change something: the field has a default,
 * is not a password (a field can opt out with `rollbackable: false`), and holds another value than the default
 * (an empty field counts as not set yet).
 */
export function FieldRollbackButton({
  field,
  value,
  onChange,
  disabled,
}: {
  field: FieldDef;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const supportsRollback = field.rollbackable !== false && field.defaultValue !== undefined && field.type !== "password";
  if (!supportsRollback || value === field.defaultValue || value === "") return null;
  return (
    <ActionButton
      size="xs"
      variant="ghost"
      square
      onClick={() => onChange(field.defaultValue ?? "")}
      disabled={disabled}
      title={t("settingsClient.fieldRestoreDefault", { value: field.defaultValue ?? "" })}
      aria-label={t("settingsClient.fieldRestoreAria", { label: t(field.labelKey) })}
    >
      <RotateCcw size={14} aria-hidden />
    </ActionButton>
  );
}
