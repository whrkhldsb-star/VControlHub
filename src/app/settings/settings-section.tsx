"use client";

/**
 * A settings section as a card: its title with the badge that says its state, its description, its own on/off switch
 * in the header, its fields in a two-column grid with what it offers beside them, and a footer with the last change at
 * the left and Save at the right. A section that is switched off is only its header; its fields come back when it is
 * switched on, and its stored values stay as they are.
 */
import { type ReactNode } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { formatDateTime } from "@/lib/datetime/format";
import type { RuntimeSettingSummaryDto as RuntimeSettingSummary } from "@/lib/settings/runtime-dto";
import type { SettingUpdateMetadata } from "@/lib/settings/service";
import { Card } from "@/components/page-shell";
import { ActionButton } from "@/components/action-button";
import { StatusBadge } from "@/components/status-badge";
import { FormGrid, Notice, Switch } from "@/components/ui-primitives";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";

import { type FieldDef, type SectionDef, getSectionSaveKeys } from "./field-schema";
import { FieldRenderer } from "./settings-fields";
import { SaveButtonWithDiff, getPendingChanges } from "./settings-save-confirm";

export function latestSectionMetadata(
  keys: string[],
  metadata: Record<string, SettingUpdateMetadata>,
) {
  return (
    keys
      .map((key) => metadata[key])
      .filter((item): item is SettingUpdateMetadata => Boolean(item?.updatedAt))
      .sort(
        (a, b) =>
          new Date(b.updatedAt as Date).getTime() -
          new Date(a.updatedAt as Date).getTime(),
      )[0] ?? null
  );
}

/** "Last changed: <time> · <person>" at the left of the footer; nothing when the section has no record. */
function LastChange({ metadata }: { metadata: SettingUpdateMetadata | null }) {
  const { t, locale } = useI18n();
  if (!metadata?.updatedAt) return null;
  const time = formatDateTime(metadata.updatedAt, locale);
  return (
    <p className="text-xs text-[var(--text-muted)]">
      {metadata.actorName
        ? t("settingsClient.lastChange", { time, actor: metadata.actorName })
        : t("settingsClient.lastChangeAt", { time })}
    </p>
  );
}

type SchemaDrivenSectionProps = {
  section: SectionDef;
  settings: Record<string, string>;
  initialSettings: Record<string, string>;
  updateField: (key: string, value: string) => void;
  runtimeSummaryByKey: Map<string, RuntimeSettingSummary>;
  auditMetadata: SettingUpdateMetadata | null;
  saving: boolean;
  /** Another section is being saved: this one's button waits without saying "saving". */
  saveDisabled?: boolean;
  /** Why this section's last save was refused; shown by its Save button. */
  saveError?: string | null;
  /** The same, for each field that was refused. */
  fieldErrors?: Record<string, string>;
  onSave: () => void;
  diffExpanded: boolean;
  onToggleDiff: () => void;
  blurredHighRiskKeys: Set<string>;
  onHighRiskBlur: (field: FieldDef, currentValue: string) => void;
  onHighRiskChange: (field: FieldDef) => void;
  /** What the section offers beside its fields (a channel test, the Turnstile check): under them. */
  extra?: ReactNode;
};

export function SchemaDrivenSection({
  section,
  settings,
  initialSettings,
  updateField,
  runtimeSummaryByKey,
  auditMetadata,
  saving,
  saveDisabled = false,
  saveError,
  fieldErrors,
  onSave,
  diffExpanded,
  onToggleDiff,
  blurredHighRiskKeys,
  onHighRiskBlur,
  onHighRiskChange,
  extra,
}: SchemaDrivenSectionProps) {
  const { t } = useI18n();
  const descriptionKey = typeof section.descriptionKey === "function" ? section.descriptionKey(settings) : section.descriptionKey;
  const badgeKey = typeof section.badgeKey === "function" ? section.badgeKey(settings) : section.badgeKey;
  const badgeTone = (typeof section.badgeTone === "function" ? section.badgeTone(settings) : section.badgeTone) ?? "accent";
  const switchField = section.headerSwitchKey ? section.fields.find((f) => f.key === section.headerSwitchKey) : undefined;
  const on = !switchField || settings[switchField.key] === "true";
  const pendingChanges = getPendingChanges([section], settings, initialSettings);
  // A refusal of a field shows that field even while the section is off: a mark nobody can see fixes nothing.
  const showFields = on || Object.keys(fieldErrors ?? {}).length > 0;
  // Switching a section off is a change to save, so Save stays while there is one.
  const showFooter = getSectionSaveKeys(section).length > 0 && (on || pendingChanges.length > 0 || Boolean(saveError));
  const Body = section.asForm ? "form" : "div";

  return (
    <Card
      as="section"
      id={section.id}
      padding="lg"
      title={badgeKey ? (
        <span className="flex flex-wrap items-center gap-2">
          {t(section.titleKey)}
          <StatusBadge size="sm" tone={badgeTone}>{t(badgeKey)}</StatusBadge>
        </span>
      ) : t(section.titleKey)}
      description={t(descriptionKey)}
      actions={switchField ? (
        <Switch label={t(switchField.labelKey)} checked={on} onCheckedChange={(next) => updateField(switchField.key, next ? "true" : "false")} />
      ) : section.id === "navigation" && settings["navigation.hiddenPages"] ? (
        <ActionButton size="sm" variant="outline" onClick={() => updateField("navigation.hiddenPages", "")}>
          {t("settingsClient.navigation.showAll")}
        </ActionButton>
      ) : undefined}
      footer={showFooter ? (
        <SaveButtonWithDiff
          leading={<LastChange metadata={auditMetadata} />}
          pendingChanges={pendingChanges}
          expanded={diffExpanded}
          onToggleExpand={onToggleDiff}
          saving={saving}
          disabled={saveDisabled}
          error={saveError}
          onClick={onSave}
        />
      ) : undefined}
    >
      {showFields ? (
        <Body className="space-y-4" {...(section.asForm ? { onSubmit: (event: React.FormEvent) => event.preventDefault() } : {})}>
          {section.noticeBannerKey ? <Notice tone="info" compact>{t(section.noticeBannerKey)}</Notice> : null}
          <FormGrid>
            {section.fields.filter((field) => field !== switchField).map((field) => {
              const helperKey = typeof field.helperTextKey === "function" ? field.helperTextKey(settings) : field.helperTextKey;
              return (
                <FieldRenderer
                  key={field.key}
                  field={field}
                  value={settings[field.key] ?? field.defaultValue ?? ""}
                  disabled={field.disabled ? field.disabled(settings) : false}
                  // A helper that speaks of the time of day names the platform's zone.
                  helperText={helperKey ? t(helperKey, { zone: APP_TIME_ZONE }) : undefined}
                  error={fieldErrors?.[field.key]}
                  onChange={(next) => {
                    updateField(field.key, next);
                    onHighRiskChange(field);
                  }}
                  runtimeSummary={runtimeSummaryByKey.get(field.key)}
                  showHighRiskWarning={blurredHighRiskKeys.has(field.key)}
                  onHighRiskBlur={(currentValue) => onHighRiskBlur(field, currentValue)}
                  savedValue={initialSettings[field.key] ?? ""}
                />
              );
            })}
          </FormGrid>
          {extra}
        </Body>
      ) : null}
    </Card>
  );
}
