"use client";

/**
 * The open conversation's settings, as a sheet laid over the top of the transcript: bounded to most of the chat
 * column's height and scrolling inside itself. It used to sit in the column's flow, where on a phone it pushed the
 * transcript down to nothing. Escape or the close button folds it away (the parent asks first when it has unsaved
 * changes).
 */
import type { SettingsPanelProps } from "./ai-settings-types";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { AiSettingsModelSelector } from "./ai-settings-model-selector";
import { ActionButton } from "@/components/action-button";
import { X } from "@/components/icons";
import { IconButton } from "@/components/ui-primitives";

export function AiSettingsPanel({
  show,
  settingsForm,
  setSettingsForm,
  modelList,
  modelsFallbackReason,
  modelsLoading,
  modelDropdownOpen,
  setModelDropdownOpen,
  modelSearch,
  setModelSearch,
  currentModelSupportsVision,
  onSaveSettings,
  onRefreshModels,
  currentMode,
  onClose,
}: SettingsPanelProps) {
  const { t } = useI18n();
  if (!show) return null;

  return (
    <div
      data-ai-settings-panel=""
      role="region"
      aria-label={t("aiPage.settings")}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !onClose) return;
        event.stopPropagation();
        onClose();
      }}
      className="absolute inset-x-0 top-0 z-20 max-h-[min(36rem,85%)] overflow-y-auto overscroll-contain border-b border-[var(--border)] bg-[var(--surface)] p-3 shadow-[var(--shadow-lg)] sm:p-4"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="ui-title-section">{t("aiPage.settings")}</h2>
        {onClose ? (
          <IconButton label={t("aiPage.settingsClose")} onClick={onClose}>
            <X size={16} aria-hidden />
          </IconButton>
        ) : null}
      </div>
      <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 md:grid-cols-4">
        <AiSettingsModelSelector
          settingsForm={settingsForm}
          setSettingsForm={setSettingsForm}
          modelList={modelList}
          modelsFallbackReason={modelsFallbackReason}
          modelsLoading={modelsLoading}
          modelDropdownOpen={modelDropdownOpen}
          setModelDropdownOpen={setModelDropdownOpen}
          modelSearch={modelSearch}
          setModelSearch={setModelSearch}
          currentModelSupportsVision={currentModelSupportsVision}
          onRefreshModels={onRefreshModels}
        />

        {/* Temperature slider */}
        <div>
          <label
            htmlFor="ai-setting-temperature"
            className="ui-label"
          >
            {t("aiPage.temperature")}{" "}
            <span className="text-[var(--color-action-text)]/70">
              {settingsForm.temperature.toFixed(2)}
            </span>
          </label>
          <div className="mt-1 flex items-center gap-2">
            <input
              id="ai-setting-temperature"
              type="range"
              min={0}
              max={2}
              step={0.01}
              value={settingsForm.temperature}
              onChange={(e) =>
                setSettingsForm((f) => ({
                  ...f,
                  temperature: parseFloat(e.target.value),
                }))
              }
              className="flex-1 h-1.5 bg-[var(--surface-elevated)] rounded-full appearance-none cursor-pointer accent-[var(--color-action)] [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:h-3 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-[var(--color-action-bg)]"
            />
          </div>
        </div>

        {/* Max Tokens */}
        <div>
          <label
            htmlFor="ai-setting-max-tokens"
            className="ui-label"
          >
            {t("aiPage.maxTokens")}
          </label>
          <select
            id="ai-setting-max-tokens"
            value={settingsForm.maxTokens}
            onChange={(e) =>
              setSettingsForm((f) => ({
                ...f,
                maxTokens: parseInt(e.target.value),
              }))
            }
            className={cn(UI_INPUT, "w-full mt-1 text-xs")}
          >
            {[512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 128000].map(
              (v) => (
                <option key={v} value={v}>
                  {v.toLocaleString()}
                </option>
              ),
            )}
          </select>
        </div>

        {/* Top P slider */}
        <div>
          <label
            htmlFor="ai-setting-top-p"
            className="ui-label"
          >
            {t("aiPage.topP")}{" "}
            <span className="text-[var(--color-action-text)]/70">
              {settingsForm.topP.toFixed(2)}
            </span>
          </label>
          <div className="mt-1 flex items-center gap-2">
            <input
              id="ai-setting-top-p"
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={settingsForm.topP}
              onChange={(e) =>
                setSettingsForm((f) => ({
                  ...f,
                  topP: parseFloat(e.target.value),
                }))
              }
              className="flex-1 h-1.5 bg-[var(--surface-elevated)] rounded-full appearance-none cursor-pointer accent-[var(--color-action)] [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:h-3 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-[var(--color-action-bg)]"
            />
          </div>
        </div>

        {/* Frequency Penalty slider */}
        <div>
          <label
            htmlFor="ai-setting-freq-pen"
            className="ui-label"
          >
            {t("aiPage.frequencyPenalty")}{" "}
            <span className="text-[var(--color-action-text)]/70">
              {settingsForm.frequencyPenalty.toFixed(2)}
            </span>
          </label>
          <div className="mt-1 flex items-center gap-2">
            <input
              id="ai-setting-freq-pen"
              type="range"
              min={-2}
              max={2}
              step={0.01}
              value={settingsForm.frequencyPenalty}
              onChange={(e) =>
                setSettingsForm((f) => ({
                  ...f,
                  frequencyPenalty: parseFloat(e.target.value),
                }))
              }
              className="flex-1 h-1.5 bg-[var(--surface-elevated)] rounded-full appearance-none cursor-pointer accent-[var(--color-action)] [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:h-3 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-[var(--color-action-bg)]"
            />
          </div>
        </div>

        {/* Presence Penalty slider */}
        <div>
          <label
            htmlFor="ai-setting-pres-pen"
            className="ui-label"
          >
            {t("aiPage.presencePenalty")}{" "}
            <span className="text-[var(--color-action-text)]/70">
              {settingsForm.presencePenalty.toFixed(2)}
            </span>
          </label>
          <div className="mt-1 flex items-center gap-2">
            <input
              id="ai-setting-pres-pen"
              type="range"
              min={-2}
              max={2}
              step={0.01}
              value={settingsForm.presencePenalty}
              onChange={(e) =>
                setSettingsForm((f) => ({
                  ...f,
                  presencePenalty: parseFloat(e.target.value),
                }))
              }
              className="flex-1 h-1.5 bg-[var(--surface-elevated)] rounded-full appearance-none cursor-pointer accent-[var(--color-action)] [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:h-3 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-[var(--color-action-bg)]"
            />
          </div>
        </div>

        {/* Vision toggle */}
        <div className="flex items-end gap-2">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={settingsForm.enableVision}
              onChange={(e) =>
                setSettingsForm((f) => ({
                  ...f,
                  enableVision: e.target.checked,
                }))
              }
              className="rounded-lg border-[var(--border)] bg-[var(--input-bg)] text-[var(--color-action-text)] focus:ring-[var(--color-action-ring)]"
            />
            <span className="text-xs text-[var(--text-secondary)]">
              {t("aiPage.visionToggle")}
              {currentModelSupportsVision && (
                <span className="text-xs text-[var(--color-action-text)]/60 ml-1">
                  {t("aiPage.recommended")}
                </span>
              )}
            </span>
          </label>
        </div>

        <div className="col-span-full flex min-w-0 flex-col gap-1.5 md:col-span-2">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={settingsForm.hostingEnabled}
              onChange={(e) =>
                setSettingsForm((f) => ({
                  ...f,
                  hostingEnabled: e.target.checked,
                }))
              }
              className="rounded-lg border-[var(--border)] bg-[var(--input-bg)] text-[var(--warning)] focus:ring-[var(--warning-border)]"
            />
            <span className="text-xs text-[var(--text-secondary)]">
              {t("aiPage.hostedMode")}
            </span>
          </label>
          <p className="text-xs leading-5 text-[var(--text-secondary)]">{t("aiPage.hostedHint")}</p>
        </div>

        <div className="col-span-full min-w-0 space-y-1.5 md:col-span-2" data-current-mode="">
          <p className="text-sm font-medium" aria-live="polite">
            {t("aiPage.automationMode", {
              mode: currentMode ? t(`aiPage.mode.${currentMode}.label`) : t("aiPage.mode.toolsDisabled"),
            })}
          </p>
          <p className="text-xs leading-5 text-[var(--text-secondary)]">{t("aiPage.mode.switchInComposer")}</p>
        </div>
      </div>

      {/* System prompt */}
      <div className="mt-3">
        <label
          className="ui-label"
          htmlFor="ai-setting-system-prompt"
        >
          {t("aiPage.systemPromptLabel")}
        </label>
        <textarea
          id="ai-setting-system-prompt"
          value={settingsForm.systemPrompt}
          onChange={(e) =>
            setSettingsForm((f) => ({ ...f, systemPrompt: e.target.value }))
          }
          rows={2}
          placeholder={t("aiPage.systemPromptPlaceholder")}
          className={cn(UI_INPUT, "mt-1 resize-none text-xs")}
        />
      </div>
      <div className="mt-3 flex justify-end">
        <ActionButton type="button" onClick={onSaveSettings}>
          {t("aiPage.saveSettings")}
        </ActionButton>
      </div>
    </div>
  );
}
