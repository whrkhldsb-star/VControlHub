"use client";

/**
 * Section / sub-section chrome for the settings page.
 *
 * Extracted from settings-client.tsx in R31:
 *   - `CollapsibleSection`   — the <details>+<summary> shell with icon /
 *                              title / badge / header-extra slot.
 *   - `AuditSummary`         — the small "recently updated" amber chip
 *                              shown in each section header.
 *   - `SchemaDrivenSection`  — the per-section renderer that maps a
 *                              SectionDef + current settings into a
 *                              <CollapsibleSection> containing one
 *                              <FieldRenderer> per field plus the
 *                              SaveButtonWithDiff CTA.
 *   - `formatMetadataDate` / `latestSectionMetadata` — helpers used by
 *                              both this module and the main shell.
 */
import { type ReactNode, type SyntheticEvent } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { formatDateTime } from "@/lib/datetime/format";
import type { Locale } from "@/lib/i18n/translations";
import type { RuntimeSettingSummaryDto as RuntimeSettingSummary } from "@/lib/runtime-settings/dto";
import type { SettingUpdateMetadata } from "@/lib/settings/service";
import { StatusBadge, type StatusTone } from "@/components/status-badge";

import {
  type BadgeTone,
  type FieldDef,
  type SectionDef,
  getSectionSaveKeys,
} from "./field-schema";
import { FieldRenderer, SwitchField } from "./settings-fields";
import {
  SaveButtonWithDiff,
  getPendingChanges,
} from "./settings-save-confirm";
import { TwoFactorSettingsLazy } from "./two-factor-settings-lazy";
import { Notice } from "@/components/ui-primitives";
import { IconChevronRight, type NavGlyph } from "@/components/nav-icons";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";

export function formatMetadataDate(
  value: Date | string | null,
  t: (key: string, vars?: Record<string, string | number>) => string,
  locale: Locale = "zh",
) {
  if (!value) return t("settingsClient.metadataNoRecord");
  return formatDateTime(value, locale, t("settingsClient.metadataNoRecord"));
}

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

const BADGE_TONE_TO_STATUS: Record<BadgeTone, StatusTone> = {
  cyan: "accent",
  emerald: "success",
  amber: "warning",
  slate: "neutral",
};

type CollapsibleSectionProps = {
  id: string;
  icon: NavGlyph;
  title: string;
  description: string;
  badge?: string;
  badgeTone?: BadgeTone;
  open: boolean;
  onToggle: (event: SyntheticEvent<HTMLDetailsElement>) => void;
  headerExtra?: ReactNode;
  asForm?: boolean;
  children: ReactNode;
};

export function CollapsibleSection({
  id,
  icon,
  title,
  description,
  badge,
  badgeTone = "cyan",
  open,
  onToggle,
  headerExtra,
  asForm = false,
  children,
}: CollapsibleSectionProps) {
  const { t } = useI18n();
  const Icon = icon;
  const Inner = asForm ? "form" : "div";
  return (
    <section id={id} className="scroll-mt-28 border-b border-[var(--border)]">
      <details open={open} onToggle={onToggle} className="group">
        <summary
          className="cursor-pointer list-none rounded-md py-4 transition hover:bg-[var(--surface-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent)]"
          aria-label={t(open ? "settingsClient.sectionAria.collapse" : "settingsClient.sectionAria.expand", { title })}
        >
          <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
            <div className="flex min-w-0 flex-1 items-start gap-3">
              <span
                aria-hidden
                className="mt-0.5 inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-muted)] transition group-open:rotate-90"
              >
                <IconChevronRight size={14} />
              </span>
              <div className="min-w-0 flex-1">
                <h2 className="ui-title-section flex flex-wrap items-center gap-2">
                  <Icon size={16} className="shrink-0 text-[var(--text-muted)]" />
                  <span>{title}</span>
                  {badge && (
                    <StatusBadge size="sm" tone={BADGE_TONE_TO_STATUS[badgeTone] ?? "accent"}>
                      {badge}
                    </StatusBadge>
                  )}
                </h2>
                <p className="mt-1 text-xs leading-5 text-[var(--text-muted)]">{description}</p>
              </div>
            </div>
          </div>
        </summary>
        <Inner
          className="space-y-4 border-t border-[var(--border-subtle)] pb-5 pt-4"
          {...(asForm
            ? { onSubmit: (event: React.FormEvent) => event.preventDefault() }
            : {})}
        >
          {headerExtra ? (
            <div className="flex justify-end border-b border-[var(--border-subtle)] pb-3">
              {headerExtra}
            </div>
          ) : null}
          {children}
        </Inner>
      </details>
    </section>
  );
}

export function AuditSummary({
  metadata,
}: {
  metadata: SettingUpdateMetadata | null;
}) {
  const { t, locale } = useI18n();
  return (
    <div data-inset className="px-3 py-2 text-xs text-[var(--text-muted)]">
      <p className="font-medium text-[var(--text-secondary)]">{t("settingsClient.recentlyUpdated")}</p>
      <p>
        {t("settingsClient.metadataTime")}
        {formatMetadataDate(metadata?.updatedAt ?? null, t, locale)}
      </p>
      <p>
        {t("settingsClient.metadataActor")}
        {metadata?.actorName ?? t("settingsClient.metadataNoActor")}
      </p>
    </div>
  );
}

type SchemaDrivenSectionProps = {
  section: SectionDef;
  open: boolean;
  onToggle: (event: SyntheticEvent<HTMLDetailsElement>) => void;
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
  twoFactorEnabled: boolean;
  diffExpanded: boolean;
  onToggleDiff: () => void;
  // TR-014 M02
  blurredHighRiskKeys: Set<string>;
  onHighRiskBlur: (field: FieldDef, currentValue: string) => void;
  onHighRiskChange: (field: FieldDef) => void;
  /** What the section offers beside its fields (a channel test, the Turnstile check): above its Save button. */
  extra?: ReactNode;
};

export function SchemaDrivenSection({
  section,
  open,
  onToggle,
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
  twoFactorEnabled,
  diffExpanded,
  onToggleDiff,
  blurredHighRiskKeys,
  onHighRiskBlur,
  onHighRiskChange,
  extra,
}: SchemaDrivenSectionProps) {
  const { t } = useI18n();
  const saveKeys = getSectionSaveKeys(section);
  const hasSaveButton = saveKeys.length > 0;
  const descriptionKey =
    typeof section.descriptionKey === "function"
      ? section.descriptionKey(settings)
      : section.descriptionKey;
  const description = t(descriptionKey);
  const badgeKeyRaw =
    typeof section.badgeKey === "function" ? section.badgeKey(settings) : section.badgeKey;
  const badge = badgeKeyRaw ? t(badgeKeyRaw) : undefined;
  const badgeToneRaw =
    typeof section.badgeTone === "function"
      ? section.badgeTone(settings)
      : section.badgeTone;
  const badgeTone: BadgeTone = badgeToneRaw ?? "cyan";

  // SMTP's header switch lives in the headerExtra slot rather than the
  // body grid (matches the original layout).
  const headerSwitchField = section.headerSwitchKey
    ? section.fields.find((f) => f.key === section.headerSwitchKey)
    : undefined;
  const headerExtra = (
    <div className="flex flex-col gap-3 lg:items-end">
      <AuditSummary metadata={auditMetadata} />
      {headerSwitchField && (
        <SwitchField
          label={t(headerSwitchField.labelKey)}
          value={settings[headerSwitchField.key] === "true"}
          onChange={(v) =>
            updateField(headerSwitchField.key, v ? "true" : "false")
          }
        />
      )}
    </div>
  );

  return (
    <CollapsibleSection
      id={section.id}
      icon={section.icon}
      title={t(section.titleKey)}
      description={description}
      badge={
        badge ??
        (hasSaveButton
          ? t(section.id === "runtime" ? "settingsClient.sectionItemsAdvanced" : "settingsClient.sectionItems", { count: saveKeys.length })
          : section.id === "2fa"
            ? "2FA"
            : undefined)
      }
      badgeTone={badgeTone}
      open={open}
      onToggle={onToggle}
      headerExtra={headerExtra}
      asForm={section.asForm}
    >
      {section.id === "2fa" ? (
        <TwoFactorSettingsLazy enabled={twoFactorEnabled} />
      ) : (
        <>
          {section.noticeBannerKey && (
            <Notice tone="info" compact>
              {t(section.noticeBannerKey)}
            </Notice>
          )}
          {(() => {
            const renderableFields = section.fields.filter(
              (f) => f.key !== section.headerSwitchKey,
            );
            const gridClass =
              section.layout === "grid-2"
                ? "grid gap-4 md:grid-cols-2"
                : "space-y-4";
            const gridAttrs =
              section.id === "smtp"
                ? { "aria-disabled": settings["smtp.enabled"] !== "true" }
                : {};
            return (
              <div className={gridClass} {...gridAttrs}>
                {renderableFields.map((field) => {
                  const helperKey =
                    typeof field.helperTextKey === "function"
                      ? field.helperTextKey(settings)
                      : field.helperTextKey;
                  // A helper that speaks of the time of day names the platform's zone.
                  const helperText = helperKey ? t(helperKey, { zone: APP_TIME_ZONE }) : undefined;
                  const disabled = field.disabled
                    ? field.disabled(settings)
                    : false;
                  const value = settings[field.key] ?? field.defaultValue ?? "";
                  return (
                    <FieldRenderer
                      key={field.key}
                      field={field}
                      value={value}
                      disabled={disabled}
                      helperText={helperText}
                      error={fieldErrors?.[field.key]}
                      onChange={(v) => {
                        updateField(field.key, v);
                        onHighRiskChange(field);
                      }}
                      runtimeSummary={runtimeSummaryByKey.get(field.key)}
                      showHighRiskWarning={blurredHighRiskKeys.has(field.key)}
                      onHighRiskBlur={(currentValue) =>
                        onHighRiskBlur(field, currentValue)
                      }
                      savedValue={initialSettings[field.key] ?? ""}
                    />
                  );
                })}
              </div>
            );
          })()}
          {extra}
          {hasSaveButton && (
            <SaveButtonWithDiff
              pendingChanges={getPendingChanges(
                [section],
                settings,
                initialSettings,
              )}
              expanded={diffExpanded}
              onToggleExpand={onToggleDiff}
              saving={saving}
              disabled={saveDisabled}
              error={saveError}
              onClick={onSave}
            />
          )}
        </>
      )}
    </CollapsibleSection>
  );
}
