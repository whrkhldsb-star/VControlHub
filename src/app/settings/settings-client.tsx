"use client";

import { useEffect, useMemo, useState } from "react";
import { useI18n } from "@/lib/i18n/use-locale";
import type { RuntimeSettingSummaryDto as RuntimeSettingSummary } from "@/lib/settings/runtime-dto";
import type { SettingUpdateMetadata } from "@/lib/settings/service";
import { SETTINGS_SCHEMA, getSectionSaveKeys } from "./field-schema";
import { HighRiskConfirmModal } from "./settings-save-confirm";
import {
  SchemaDrivenSection,
  latestSectionMetadata,
} from "./settings-section";
import { ButtonLink } from "@/components/action-button";
import { AlertChannelUse } from "@/components/alert-channel-use";
import { QqBindingPanel } from "./qq-binding-panel";
import { ChannelTestPanel, TurnstileProbe } from "./settings-section-extras";
import { useSettingsNavigation } from "./settings-navigation";
import { TURNSTILE_KEYS, useSettingsEditor } from "./use-settings-editor";

type Props = {
  settings: Record<string, string>;
  runtimeSettings?: RuntimeSettingSummary[];
  settingUpdateMetadata?: Record<string, SettingUpdateMetadata>;
  /** The sections of the tab on screen. */
  visibleSectionIds: string[];
  onPendingChange?: (count: number) => void;
  reveal?: { id: string } | null;
};

export function SettingsClient({
  settings: initialSettings,
  runtimeSettings = [],
  settingUpdateMetadata = {},
  visibleSectionIds,
  onPendingChange,
  reveal,
}: Props) {
  const { t } = useI18n();
  const {
    settings, baselineSettings, updateField, handleSave, savingSectionId, failure, discardDialog, pendingCount,
    blurredHighRiskKeys, handleHighRiskBlur, clearHighRiskBlur, highRiskConfirm, setHighRiskConfirm,
    turnstileProbeRound, turnstileToken, setTurnstileToken, needsTurnstileProbe,
  } = useSettingsEditor(initialSettings);
  useEffect(() => { onPendingChange?.(pendingCount); }, [onPendingChange, pendingCount]);
  const { openSections, handleToggle } = useSettingsNavigation(reveal);
  // Per-section diff-pill expanded state
  const [expandedDiffs, setExpandedDiffs] = useState<Record<string, boolean>>({});
  const runtimeSummaryByKey = useMemo(
    () => new Map(runtimeSettings.map((item) => [item.key, item])),
    [runtimeSettings],
  );

  const visibleSchema = SETTINGS_SCHEMA.filter((s) => visibleSectionIds.includes(s.id));

  return (
    <div className="space-y-6">
      {visibleSchema.map((section) => (
        <SchemaDrivenSection
          key={section.id}
          section={section}
          open={openSections[section.id] ?? section.defaultOpen}
          onToggle={handleToggle(section.id)}
          settings={settings}
          initialSettings={baselineSettings}
          updateField={updateField}
          runtimeSummaryByKey={runtimeSummaryByKey}
          auditMetadata={latestSectionMetadata(
            getSectionSaveKeys(section),
            settingUpdateMetadata,
          )}
          saving={savingSectionId === section.id}
          saveDisabled={savingSectionId !== null}
          saveError={failure?.sectionId === section.id
            ? failure.message ?? t("settingsClient.fixFieldsFirst", { count: Object.keys(failure.fields).length })
            : null}
          fieldErrors={failure?.sectionId === section.id ? failure.fields : undefined}
          onSave={() => handleSave(section)}
          diffExpanded={expandedDiffs[section.id] ?? false}
          onToggleDiff={() =>
            setExpandedDiffs((prev) => ({
              ...prev,
              [section.id]: !prev[section.id],
            }))
          }
          blurredHighRiskKeys={blurredHighRiskKeys}
          onHighRiskBlur={handleHighRiskBlur}
          onHighRiskChange={clearHighRiskBlur}
          extra={section.id === "aiOps"
            ? <ButtonLink href="/ai-ops#ai-ops-settings" size="sm" variant="outline">{t("settingsClient.aiOps.chooseProvider")}</ButtonLink>
            : section.testChannel
            ? <>
              {section.id === "qq" ? <QqBindingPanel settings={settings} onFound={(openId) => updateField("qq.openId", [...new Set([...(settings["qq.openId"] ?? "").split(/[\n,;，；]+/).map((id) => id.trim()).filter(Boolean), openId])].join("\n"))} /> : null}
              <ChannelTestPanel channel={section.testChannel} settings={settings} />
              <AlertChannelUse channel={section.testChannel === "smtp" ? "email" : section.testChannel}
                refreshKey={getSectionSaveKeys(section).map((key) => baselineSettings[key] ?? "").join("\n")} />
            </>
            : needsTurnstileProbe && section.fields.some((field) => TURNSTILE_KEYS.has(field.key))
              ? <TurnstileProbe key={turnstileProbeRound} siteKey={(settings["security.turnstileSiteKey"] ?? "").trim()} token={turnstileToken} onToken={setTurnstileToken} />
              : null}
        />
      ))}
      {highRiskConfirm && (
        <HighRiskConfirmModal
          changes={highRiskConfirm.changes}
          onCancel={() => setHighRiskConfirm(null)}
          onConfirm={async () => {
            const exec = highRiskConfirm.execute;
            setHighRiskConfirm(null);
            await exec();
          }}
        />
      )}
      {discardDialog}
    </div>
  );
}
