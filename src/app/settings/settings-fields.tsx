"use client";

/**
 * Settings input field renderers — Switch / Select / Input / TextArea
 * + the FieldRenderer dispatcher that picks the right variant per
 * `field.type`.
 *
 * Extracted from settings-client.tsx. Each variant carries its
 * own a11y wiring (label htmlFor, helper id, runtime summary id, blur
 * warning id) so the main component stays a thin orchestrator.
 */
import { useEffect, useId, useRef, useState } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { isSensitiveKey, MASKED_VALUE } from "@/lib/settings/field-predicates";
import { ActionButton } from "@/components/action-button";
import { CONTROL_CLASS, Notice, Switch } from "@/components/ui-primitives";
import type { RuntimeSettingSummaryDto as RuntimeSettingSummary } from "@/lib/settings/runtime-dto";
import { runtimeSummaryLabels } from "@/lib/settings/runtime-labels";
import type { FieldDef } from "./field-schema";
import {
  FieldRiskBadge,
  FieldRollbackButton,
} from "./settings-field-risk";

type CommonProps = {
  field: FieldDef;
  value: string;
  disabled: boolean;
  helperText: string | undefined;
  onChange: (value: string) => void;
  runtimeSummary: RuntimeSettingSummary | undefined;
  showHighRiskWarning: boolean;
  onHighRiskBlur: (currentValue: string) => void;
  /** Last saved value (the section's baseline); "***" means a secret is stored. */
  savedValue?: string;
  /** Why the last save refused this field. */
  error?: string;
};

/** Under the control it is about; the control points at it. */
function FieldError({ id, children }: { id: string; children: string }) {
  return <p id={id} role="alert" className="text-xs leading-5 text-[var(--danger)]">{children}</p>;
}

export type FieldRendererProps = CommonProps;

export function FieldRenderer({
  field,
  value,
  disabled,
  helperText,
  onChange,
  runtimeSummary,
  showHighRiskWarning,
  onHighRiskBlur,
  savedValue,
  error,
}: FieldRendererProps) {
  if (field.type === "switch") {
    return <SwitchTile field={field} value={value} disabled={disabled} helperText={helperText} onChange={onChange} error={error} />;
  }
  if (field.type === "select") {
    return (
      <SelectField
        field={field}
        value={value}
        disabled={disabled}
        helperText={helperText}
        onChange={onChange}
        runtimeSummary={runtimeSummary}
        showHighRiskWarning={showHighRiskWarning}
        onHighRiskBlur={onHighRiskBlur}
        error={error}
      />
    );
  }
  if (field.type === "textarea") {
    return (
      <TextAreaField
        field={field}
        value={value}
        disabled={disabled}
        helperText={helperText}
        onChange={onChange}
        runtimeSummary={runtimeSummary}
        showHighRiskWarning={showHighRiskWarning}
        onHighRiskBlur={onHighRiskBlur}
        error={error}
      />
    );
  }
  return (
    <InputField
      field={field}
      value={value}
      disabled={disabled}
      helperText={helperText}
      onChange={onChange}
      runtimeSummary={runtimeSummary}
      showHighRiskWarning={showHighRiskWarning}
      onHighRiskBlur={onHighRiskBlur}
      savedValue={savedValue}
      error={error}
    />
  );
}

function RuntimeSummaryPanel({
  id,
  summary,
}: {
  id: string;
  summary: RuntimeSettingSummary;
}) {
  const { t } = useI18n();
  const labels = runtimeSummaryLabels(summary, t);
  return (
    <div
      id={id}
      data-inset className="px-2.5 py-2 text-xs leading-5 text-[var(--text-secondary)] [overflow-wrap:anywhere]"
    >
      <p>
        {t("settingsClient.runtimeValueLabel")}
        <strong className="text-[var(--text-primary)]">{summary.value}</strong> {labels.unit} ·{" "}
        {t("settingsClient.runtimeSourceLabel")}
        {labels.source}
      </p>
      <p>
        {t("settingsClient.runtimeAppliesLabel")}
        {labels.applies}
      </p>
      <p>
        {t("settingsClient.runtimeEnvLabel")}
        <code>{summary.env}</code> ·{" "}
        <span className="inline-block">{t("settingsClient.runtimeRangeLabel")}{summary.min}–{summary.max} {labels.rangeUnit}</span>
      </p>
      {summary.requiresRestart && (
        <p className="font-medium text-[var(--warning)]">
          {t("settingsClient.runtimeRestartWarning")}
        </p>
      )}
    </div>
  );
}

function HighRiskBlurWarning({ id }: { id: string }) {
  const { t } = useI18n();
  return (
    <Notice tone="danger" compact
      id={id}
      data-testid="high-risk-blur-warning">
      {t("settingsClient.highRiskWarning")}
    </Notice>
  );
}

export function SelectField({
  field,
  value,
  disabled,
  helperText,
  onChange,
  runtimeSummary,
  showHighRiskWarning,
  onHighRiskBlur,
  error,
}: CommonProps) {
  const { t } = useI18n();
  const inputId = useId();
  const helperId = useId();
  const runtimeId = useId();
  const warningId = useId();
  const errorId = useId();
  const describedBy =
    [
      helperText ? helperId : null,
      runtimeSummary ? runtimeId : null,
      showHighRiskWarning ? warningId : null,
      error ? errorId : null,
    ]
      .filter(Boolean)
      .join(" ") || undefined;
  // compat(remove by 2027-06-30): keep persisted legacy option values visible until migrated
  const options = (field.options ?? []).filter((opt) => !opt.legacy || opt.value === value);
  // If the persisted value isn't one of the listed options (legacy rows,
  // custom edit), still render it as the current selection so users can
  // see and switch away.
  const normalizedValue = options.some((opt) => opt.value === value)
    ? value
    : field.defaultValue ?? options[0]?.value ?? "";
  // One-shot write-back so dirty baseline / save payload match the visible
  // select when DB holds a removed option (or empty) while UI shows default.
  const legacySyncKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (normalizedValue === value) {
      legacySyncKeyRef.current = null;
      return;
    }
    if (disabled) return;
    const syncKey = `${field.key}:${value}->${normalizedValue}`;
    if (legacySyncKeyRef.current === syncKey) return;
    legacySyncKeyRef.current = syncKey;
    onChange(normalizedValue);
  }, [disabled, field.key, normalizedValue, onChange, value]);
  return (
    <div data-inset=""
      data-form-field
      className={`space-y-1.5 p-3.5 transition ${
        disabled
          ? "opacity-70"
          : "focus-within:border-[var(--accent-border)] focus-within:bg-[var(--surface)]"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <label
          htmlFor={inputId}
          className="flex flex-1 items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)] "
        >
          {t(field.labelKey)}
        </label>
        <FieldRiskBadge level={field.riskLevel} />
        <FieldRollbackButton
          field={field}
          value={value}
          onChange={onChange}
          disabled={disabled}
        />
      </div>
      <select
        id={inputId}
        data-input
        value={normalizedValue}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => onHighRiskBlur(normalizedValue)}
        disabled={disabled}
        aria-describedby={describedBy}
        aria-invalid={error ? true : undefined}
        className={CONTROL_CLASS}
      >
        {options.map((opt) => (
          <option key={opt.value} value={opt.value} className="bg-[var(--surface)] text-[var(--text-primary)]">
            {t(opt.labelKey)}
          </option>
        ))}
      </select>
      {error && <FieldError id={errorId}>{error}</FieldError>}
      {showHighRiskWarning && <HighRiskBlurWarning id={warningId} />}
      {helperText && (
        <p id={helperId} className="text-xs leading-5 text-[var(--text-muted)]">
          {helperText}
        </p>
      )}
      {runtimeSummary && (
        <RuntimeSummaryPanel id={runtimeId} summary={runtimeSummary} />
      )}
    </div>
  );
}

export function InputField({
  field,
  value,
  disabled,
  helperText,
  onChange,
  runtimeSummary,
  showHighRiskWarning,
  onHighRiskBlur,
  savedValue,
  error,
}: CommonProps) {
  const { t } = useI18n();
  const inputId = useId();
  const helperId = useId();
  const runtimeId = useId();
  const warningId = useId();
  const errorId = useId();
  // A stored secret arrives as the "***" sentinel, which the settings API
  // skips on save. The field shows it empty, so whatever is typed or pasted
  // is the new secret verbatim; emptying the field again keeps the stored
  // secret, and only the explicit clear button removes it. "Stored" follows
  // the last saved value, so it stays right across saves without a reload.
  const secretStored = isSensitiveKey(field.key) && savedValue === MASKED_VALUE;
  // The value this field last produced while a secret is stored, and whether
  // the clear button was used. Any other value (a save normalising the field
  // back to "***", a section reset) ends that edit.
  const [secretEdit, setSecretEdit] = useState<{ value: string; cleared: boolean } | null>(null);
  const secretEditActive = secretEdit !== null && secretEdit.value === value;
  const storedSecretKept = secretStored && value === MASKED_VALUE && !secretEditActive;
  const describedBy =
    [
      helperText ? helperId : null,
      runtimeSummary ? runtimeId : null,
      showHighRiskWarning ? warningId : null,
      error ? errorId : null,
    ]
      .filter(Boolean)
      .join(" ") || undefined;
  const handleChange = (next: string) => {
    if (!secretStored) {
      onChange(next);
      return;
    }
    const cleared = secretEditActive && secretEdit.cleared;
    if (next === "" && !cleared) {
      setSecretEdit(null);
      onChange(MASKED_VALUE);
      return;
    }
    setSecretEdit({ value: next, cleared });
    onChange(next);
  };
  return (
    <div data-inset=""
      data-form-field
      className={`space-y-1.5 p-3.5 transition ${
        disabled
          ? "opacity-70"
          : "focus-within:border-[var(--accent-border)] focus-within:bg-[var(--surface)]"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <label
          htmlFor={inputId}
          className="flex flex-1 items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)] "
        >
          {t(field.labelKey)}
        </label>
        <FieldRiskBadge level={field.riskLevel} />
        {storedSecretKept && (
          <ActionButton
            size="xs"
            variant="ghost"
            onClick={() => {
              setSecretEdit({ value: "", cleared: true });
              onChange("");
            }}
            disabled={disabled}
            aria-label={t("settingsClient.secretClearAria", { label: t(field.labelKey) })}
          >
            {t("settingsClient.secretClear")}
          </ActionButton>
        )}
        <FieldRollbackButton
          field={field}
          value={value}
          onChange={onChange}
          disabled={disabled}
        />
      </div>
      <input
        id={inputId}
        data-input
        type={field.type}
        value={storedSecretKept ? "" : value}
        onChange={(e) => handleChange(e.target.value)}
        onBlur={() => onHighRiskBlur(value)}
        placeholder={storedSecretKept
          ? t("settingsClient.secretStoredPlaceholder")
          : field.placeholderKey ? t(field.placeholderKey) : field.defaultValue ?? ""}
        autoComplete={field.autoComplete}
        disabled={disabled}
        aria-describedby={describedBy}
        aria-invalid={error ? true : undefined}
        className={CONTROL_CLASS}
      />
      {error && <FieldError id={errorId}>{error}</FieldError>}
      {showHighRiskWarning && <HighRiskBlurWarning id={warningId} />}
      {helperText && (
        <p id={helperId} className="text-xs leading-5 text-[var(--text-muted)]">
          {helperText}
        </p>
      )}
      {runtimeSummary && (
        <RuntimeSummaryPanel id={runtimeId} summary={runtimeSummary} />
      )}
    </div>
  );
}

export function TextAreaField({
  field,
  value,
  disabled,
  helperText,
  onChange,
  showHighRiskWarning,
  onHighRiskBlur,
  error,
}: CommonProps) {
  const { t } = useI18n();
  const inputId = useId();
  const helperId = useId();
  const warningId = useId();
  const errorId = useId();
  return (
    <div data-inset=""
      data-form-field
      className={`space-y-1.5 p-3.5 transition ${
        disabled
          ? "opacity-70"
          : "focus-within:border-[var(--accent-border)] focus-within:bg-[var(--surface)]"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <label
          htmlFor={inputId}
          className="flex flex-1 items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)] "
        >
          {t(field.labelKey)}
        </label>
        <FieldRiskBadge level={field.riskLevel} />
        <FieldRollbackButton
          field={field}
          value={value}
          onChange={onChange}
          disabled={disabled}
        />
      </div>
      <textarea
        id={inputId}
        data-input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => onHighRiskBlur(value)}
        placeholder={field.placeholderKey ? t(field.placeholderKey) : field.defaultValue ?? ""}
        disabled={disabled}
        aria-describedby={
          [helperText ? helperId : null, showHighRiskWarning ? warningId : null, error ? errorId : null]
            .filter(Boolean)
            .join(" ") || undefined
        }
        aria-invalid={error ? true : undefined}
        rows={4}
        className={`${CONTROL_CLASS} min-h-[6rem] resize-y`}
      />
      {error && <FieldError id={errorId}>{error}</FieldError>}
      {showHighRiskWarning && <HighRiskBlurWarning id={warningId} />}
      {helperText && (
        <p id={helperId} className="text-xs leading-5 text-[var(--text-muted)]">
          {helperText}
        </p>
      )}
    </div>
  );
}

/** A switch among a section's fields: a tile like theirs, with what it does under it. */
function SwitchTile({ field, value, disabled, helperText, onChange, error }: Pick<CommonProps, "field" | "value" | "disabled" | "helperText" | "onChange" | "error">) {
  const { t } = useI18n();
  const helperId = useId();
  const errorId = useId();
  const label = t(field.labelKey);
  return (
    <div data-inset="" data-form-field className={`space-y-1.5 p-3.5 ${disabled ? "opacity-70" : ""}`}>
      <div className="flex items-center justify-between gap-3">
        <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
          {label}
          <FieldRiskBadge level={field.riskLevel} />
        </span>
        <Switch
          label={label}
          checked={value === "true"}
          disabled={disabled}
          onCheckedChange={(next) => onChange(next ? "true" : "false")}
          aria-describedby={[helperText ? helperId : null, error ? errorId : null].filter(Boolean).join(" ") || undefined}
        />
      </div>
      {error && <FieldError id={errorId}>{error}</FieldError>}
      {helperText && <p id={helperId} className="text-xs leading-5 text-[var(--text-muted)]">{helperText}</p>}
    </div>
  );
}

/** The switch in a section's head, which turns the whole section on. */
export function SwitchField({ label, value, onChange }: { label: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-sm text-[var(--text-secondary)]">{label}</span>
      <Switch label={label} checked={value} onCheckedChange={onChange} />
    </div>
  );
}
