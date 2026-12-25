"use client";

/**
 * The fields of a settings section, one `FormField` each and without a box of their own. The label row carries the
 * risk mark beside the label and, at its end, the clear button of a stored secret or the reset; a switch stands before it.
 * Under the control: the refusal, or the hint followed by what the running platform says about the value.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { isSensitiveKey, MASKED_VALUE } from "@/lib/settings/field-predicates";
import { ActionButton } from "@/components/action-button";
import { FormField, Notice, Switch } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import type { RuntimeSettingSummaryDto as RuntimeSettingSummary } from "@/lib/settings/runtime-dto";
import { runtimeSummaryLabels } from "@/lib/settings/runtime-labels";
import type { FieldDef } from "./field-schema";
import { FieldRiskBadge, FieldRollbackButton } from "./settings-field-risk";
import { NavigationField } from "./navigation-field";

export type FieldRendererProps = {
  field: FieldDef;
  value: string;
  disabled: boolean;
  helperText: string | undefined;
  onChange: (value: string) => void;
  runtimeSummary?: RuntimeSettingSummary;
  showHighRiskWarning: boolean;
  onHighRiskBlur: (currentValue: string) => void;
  /** Last saved value (the section's baseline); "***" means a secret is stored. */
  savedValue?: string;
  /** Why the last save refused this field. */
  error?: string;
};

/**
 * Two muted lines under the hint: the range with when a change applies, and where the value comes from with its
 * variable. The running value only when it differs from what the field shows; the restart warning when one is needed.
 */
function RuntimeLines({ summary, value }: { summary: RuntimeSettingSummary; value: string }) {
  const { t } = useI18n();
  const labels = runtimeSummaryLabels(summary, t);
  return (
    <>
      <span className="block">{summary.min}–{summary.max} {labels.rangeUnit} · {labels.applies}</span>
      <span className="block">{labels.source} · <code className="[overflow-wrap:anywhere]">{summary.env}</code></span>
      {String(summary.value) === value.trim() ? null : (
        <span className="block">{t("settingsClient.runtimeValueLabel")}<strong className="font-medium text-[var(--text-secondary)]">{summary.value}</strong> {labels.unit}</span>
      )}
      {summary.requiresRestart ? <span className="block text-[var(--warning)]">{t("settingsClient.runtimeRestartWarning")}</span> : null}
    </>
  );
}

/** The block every field shares: label row, the control, the warning after a high-risk edit, and the lines under it. */
function FieldBlock({ field, controlId, value, helperText, runtimeSummary, showHighRiskWarning, error, actions, children }: {
  field: FieldDef;
  controlId: string;
  value: string;
  helperText: string | undefined;
  runtimeSummary?: RuntimeSettingSummary;
  showHighRiskWarning: boolean;
  error?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const hint = helperText || runtimeSummary
    ? <>{helperText}{runtimeSummary ? <RuntimeLines summary={runtimeSummary} value={value} /> : null}</>
    : undefined;
  return (
    <FormField label={t(field.labelKey)} htmlFor={controlId} mark={<FieldRiskBadge level={field.riskLevel} />} actions={actions}
      error={error} hint={hint} className={field.type === "textarea" ? "md:col-span-2" : undefined}>
      {children}
      {showHighRiskWarning ? (
        <Notice tone="danger" compact id={`${controlId}-warning`} data-testid="high-risk-blur-warning">{t("settingsClient.highRiskWarning")}</Notice>
      ) : null}
    </FormField>
  );
}

const warningIdOf = (controlId: string, shown: boolean) => (shown ? `${controlId}-warning` : undefined);

export function FieldRenderer(props: FieldRendererProps) {
  if (props.field.type === "navigation") return <NavigationField value={props.value} onChange={props.onChange} />;
  if (props.field.type === "switch") return <SwitchField {...props} />;
  if (props.field.type === "select") return <SelectField {...props} />;
  if (props.field.type === "textarea") return <TextAreaField {...props} />;
  return <InputField {...props} />;
}

function SelectField({ field, value, disabled, onChange, showHighRiskWarning, onHighRiskBlur, ...rest }: FieldRendererProps) {
  const { t } = useI18n();
  const controlId = useId();
  // compat(remove by 2027-06-30): keep persisted legacy option values visible until migrated
  const options = (field.options ?? []).filter((opt) => !opt.legacy || opt.value === value);
  // A persisted value that is not one of the options (a removed option, an empty row) shows as the default, so
  // the person sees a choice and can switch away from it.
  const normalizedValue = options.some((opt) => opt.value === value)
    ? value
    : field.defaultValue ?? options[0]?.value ?? "";
  // One-shot write-back so dirty baseline / save payload match the visible select.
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
    <FieldBlock field={field} controlId={controlId} value={normalizedValue} showHighRiskWarning={showHighRiskWarning} {...rest}
      actions={<FieldRollbackButton field={field} value={value} onChange={onChange} disabled={disabled} />}>
      <select
        id={controlId}
        data-input
        value={normalizedValue}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => onHighRiskBlur(normalizedValue)}
        disabled={disabled}
        aria-describedby={warningIdOf(controlId, showHighRiskWarning)}
        className={UI_INPUT}
      >
        {options.map((opt) => (
          <option key={opt.value} value={opt.value} className="bg-[var(--surface)] text-[var(--text-primary)]">
            {t(opt.labelKey)}
          </option>
        ))}
      </select>
    </FieldBlock>
  );
}

export function InputField({ field, value, disabled, onChange, showHighRiskWarning, onHighRiskBlur, savedValue, ...rest }: FieldRendererProps) {
  const { t } = useI18n();
  const controlId = useId();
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
    <FieldBlock field={field} controlId={controlId} value={value} showHighRiskWarning={showHighRiskWarning} {...rest}
      actions={<>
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
        <FieldRollbackButton field={field} value={value} onChange={onChange} disabled={disabled} />
      </>}>
      <input
        id={controlId}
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
        aria-describedby={warningIdOf(controlId, showHighRiskWarning)}
        className={UI_INPUT}
      />
    </FieldBlock>
  );
}

function TextAreaField({ field, value, disabled, onChange, showHighRiskWarning, onHighRiskBlur, ...rest }: FieldRendererProps) {
  const { t } = useI18n();
  const controlId = useId();
  return (
    <FieldBlock field={field} controlId={controlId} value={value} showHighRiskWarning={showHighRiskWarning} {...rest} runtimeSummary={undefined}
      actions={<FieldRollbackButton field={field} value={value} onChange={onChange} disabled={disabled} />}>
      <textarea
        id={controlId}
        data-input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => onHighRiskBlur(value)}
        placeholder={field.placeholderKey ? t(field.placeholderKey) : field.defaultValue ?? ""}
        disabled={disabled}
        aria-describedby={warningIdOf(controlId, showHighRiskWarning)}
        rows={4}
        className={`${UI_INPUT} min-h-[6rem] resize-y`}
      />
    </FieldBlock>
  );
}

/** A switch among a section's fields: the same block, with the switch before its label. */
function SwitchField({ field, value, disabled, helperText, onChange, error }: FieldRendererProps) {
  const { t } = useI18n();
  const controlId = useId();
  return (
    <FormField label={t(field.labelKey)} htmlFor={controlId} mark={<FieldRiskBadge level={field.riskLevel} />} error={error} hint={helperText}
      lead={<Switch
        id={controlId}
        label={t(field.labelKey)}
        checked={value === "true"}
        disabled={disabled}
        onCheckedChange={(next) => onChange(next ? "true" : "false")}
        aria-describedby={error ? `${controlId}-error` : helperText ? `${controlId}-hint` : undefined}
      />} />
  );
}
