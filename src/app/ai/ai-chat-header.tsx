"use client";

/**
 * The open conversation's header: one compact row on every screen, so the transcript keeps the height. The title,
 * the model (one click switches it), the Full auto status with its way out and its renewal, and the settings stay
 * one tap away; rename, export and clear sit in a "more" menu below the desktop width.
 */
import { useRef, useState } from "react";

import { useI18n } from "@/lib/i18n/use-locale";

import type { ConvItem, ModelInfo, Provider, ModelCapabilities } from "./ai-types";
import { formatCountdown } from "./ai-automation-mode";
import type { AutomationModeController } from "./hooks/use-automation-mode";
import { ActionButton } from "@/components/action-button";
import { Download, Pencil, Settings, Trash2, X, Zap } from "@/components/icons";
import { IconMore } from "@/components/nav-icons";
import { Chip, IconButton, Notice } from "@/components/ui-primitives";
import { Menu, MenuItem, MenuSeparator, useDismiss } from "@/components/ui/menu";

/**
 * While Full auto is on, its time left ticks in the header; the badge renews the window (the dialog asks for the new
 * duration) and the button beside it goes back to Manual at once. Once it ended, the header says so and offers to turn
 * it on again (the composer's badge says what is in effect).
 */
function FullAutoStatus({ automation }: { automation: AutomationModeController }) {
  const { t } = useI18n();
  const { effective } = automation;
  if (!automation.hostingEnabled || effective.requested !== "FULL_AUTO") return null;
  if (effective.effective === "FULL_AUTO" && effective.remainingMs !== null) {
    const time = formatCountdown(effective.remainingMs, t);
    return (
      <div data-full-auto-status="active" className="flex shrink-0 items-center gap-1">
        {/* The badge is the renewal: one click opens the dialog with the durations, from now. */}
        <Chip
          tone="danger"
          icon={<Zap size={12} aria-hidden className="shrink-0" />}
          title={automation.fullAutoLockMessage ?? t("aiPage.fullAuto.extendTitle", { time })}
          disabled={automation.busy || Boolean(automation.fullAutoLockMessage)}
          onClick={() => automation.requestMode("FULL_AUTO")}
          data-full-auto-extend=""
          className="max-w-[10rem] tabular-nums"
        >
          <span role="timer" aria-label={t("aiPage.fullAuto.countdownAria", { time })} className="truncate">
            <span className="sm:hidden">{time}</span>
            <span className="hidden sm:inline">{t("aiPage.fullAuto.countdown", { time })}</span>
          </span>
        </Chip>
        <ActionButton
          size="xs"
          variant="secondary"
          loading={automation.busy}
          onClick={automation.dropToConfirm}
          aria-label={t("aiPage.fullAuto.drop")}
          title={t("aiPage.fullAuto.drop")}
          icon={<X size={12} aria-hidden />}
        >
          <span className="hidden sm:inline">{t("aiPage.fullAuto.drop")}</span>
        </ActionButton>
      </div>
    );
  }
  if (effective.reasons.includes("expired")) {
    return (
      <div data-full-auto-status="expired" className="flex shrink-0 items-center gap-1.5 text-xs text-[var(--warning)]">
        <span className="hidden md:inline">{t("aiPage.fullAuto.expired")}</span>
        <span className="hidden sm:inline md:hidden">{t("aiPage.fullAuto.expiredShort")}</span>
        <ActionButton
          size="xs"
          variant="secondary"
          disabled={automation.busy || Boolean(automation.fullAutoLockMessage)}
          onClick={() => automation.requestMode("FULL_AUTO")}
          title={automation.fullAutoLockMessage ?? t("aiPage.fullAuto.expired")}
          icon={<Zap size={12} aria-hidden />}
        >
          {t("aiPage.fullAuto.renew")}
        </ActionButton>
      </div>
    );
  }
  return null;
}

interface ChatHeaderProps {
  activeConv: ConvItem;
  activeProvider: Provider | null;
  currentModelCaps: ModelCapabilities;
  /** Live model list of the active provider (empty until probed). */
  modelList?: ModelInfo[];
  /** Why `modelList` is the provider's saved list, when the provider did not give its own. */
  modelsFallbackReason?: string | null;
  /** One-step model switch (PATCH + refresh). */
  onQuickSwitchModel?: (model: string) => void;
  sidebarShown?: boolean;
  onToggleSidebar: () => void;
  onToggleSettings: () => void;
  /** The settings sheet is open (the button shows it pressed). */
  settingsOpen?: boolean;
  onClearMessages: () => void;
  onRenameConv: () => void;
  onExportConv: () => void;
  /** The conversation's working mode: shows the Full auto countdown, its renewal and the way back to Manual. */
  automation?: AutomationModeController;
}

export function AiChatHeader({
  activeConv,
  activeProvider,
  currentModelCaps,
  modelList = [],
  modelsFallbackReason = null,
  onQuickSwitchModel,
  sidebarShown,
  onToggleSidebar,
  onToggleSettings,
  settingsOpen = false,
  onClearMessages,
  onRenameConv,
  onExportConv,
  automation,
}: ChatHeaderProps) {
  const { t } = useI18n();
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useDismiss({ open: modelMenuOpen, refs: [menuRef], onDismiss: () => setModelMenuOpen(false) });

  const switchableModels = modelList.length > 0
    ? Array.from(new Set([activeConv.model, ...modelList.map((m) => m.id).filter(Boolean)])).filter(Boolean)
    : activeConv.model
      ? [activeConv.model]
      : [];
  const capabilities = [
    activeConv.enableVision && t("aiPage.vision"),
    currentModelCaps.video && t("aiPage.videoCap"),
    currentModelCaps.audio && t("aiPage.audioCap"),
    currentModelCaps.document && t("aiPage.documentCap"),
  ].filter(Boolean).join(t("common.listSeparator"));

  return (
    <header
      data-ai-chat-header=""
      className="relative flex min-w-0 shrink-0 items-center gap-1.5 border-b border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 sm:gap-2 sm:px-4 sm:py-2"
    >
      {!sidebarShown && (
        <IconButton label={t("common.openSidebar")} onClick={onToggleSidebar}>
          <svg className="h-5 w-5" fill="none" stroke="currentColor" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M4 6h16M4 12h16M4 18h16" />
          </svg>
        </IconButton>
      )}
      <div className="min-w-0 flex-1">
        <h1 className="ui-title-section truncate" title={activeConv.title}>{activeConv.title}</h1>
        <div ref={menuRef} className="relative flex min-w-0 items-center gap-2">
          <button
            type="button"
            disabled={!onQuickSwitchModel || switchableModels.length === 0}
            onClick={() => setModelMenuOpen((open) => !open)}
            aria-expanded={modelMenuOpen}
            aria-haspopup="listbox"
            title={t("aiPage.quickSwitchModelTitle")}
            className="flex min-w-0 max-w-full items-center gap-1 text-xs text-[var(--text-muted)] transition enabled:hover:text-[var(--accent)] disabled:cursor-default max-sm:min-h-8"
          >
            <span className="truncate">
              {t("aiPage.modelCaps", { provider: activeProvider?.name || t("aiPage.unknown"), model: activeConv.model })}
            </span>
            {onQuickSwitchModel && switchableModels.length > 0 && (
              <svg className="h-3 w-3 shrink-0" fill="none" stroke="currentColor" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
              </svg>
            )}
          </button>
          {capabilities ? (
            // Secondary: on a phone it gives way to the title and the model.
            <span data-model-capabilities="" className="hidden min-w-0 truncate text-xs text-[var(--text-muted)] md:inline">{capabilities}</span>
          ) : null}
          {modelMenuOpen && (
            <div data-popover className="absolute left-0 top-full z-30 mt-1 max-h-64 w-72 max-w-[calc(100vw-2rem)] overflow-y-auto">
              {/* As in the settings sheet: a saved list is not presented as what the provider offers now. */}
              {modelsFallbackReason ? (
                <Notice tone="warning" compact title={modelsFallbackReason} className="mb-1">{t("aiPage.modelsFallback")}</Notice>
              ) : null}
              <div role="listbox" aria-label={t("aiPage.quickSwitchModelTitle")}>
                {switchableModels.map((model) => (
                  <button
                    key={model}
                    type="button"
                    role="option"
                    aria-selected={model === activeConv.model}
                    onClick={() => {
                      setModelMenuOpen(false);
                      if (model !== activeConv.model) onQuickSwitchModel?.(model);
                    }}
                    data-menu-item
                    className={model === activeConv.model ? "font-medium !text-[var(--accent)]" : undefined}
                  >
                    <span className="min-w-0 truncate font-mono">{model}</span>
                    {model === activeConv.model && (
                      <svg className="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                      </svg>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
      {automation ? <FullAutoStatus automation={automation} /> : null}
      <ActionButton
        type="button"
        size="sm"
        variant={settingsOpen ? "outline" : "secondary"}
        onClick={onToggleSettings}
        aria-label={t("aiPage.settings")}
        aria-expanded={settingsOpen}
        title={t("aiPage.settings")}
        icon={<Settings size={15} aria-hidden="true" />}
      >
        <span className="hidden lg:inline">{t("aiPage.settings")}</span>
      </ActionButton>
      {/* Desktop: the three actions side by side. Below it: one "more" menu. */}
      <div className="hidden items-center gap-1.5 lg:flex">
        <ActionButton type="button" size="sm" variant="secondary" onClick={onRenameConv} aria-label={t("aiPage.rename")} title={t("aiPage.rename")} icon={<Pencil size={15} aria-hidden="true" />}>
          {t("aiPage.rename")}
        </ActionButton>
        <ActionButton type="button" size="sm" variant="secondary" onClick={onExportConv} aria-label={t("aiPage.exportTitle")} title={t("aiPage.exportTitle")} icon={<Download size={15} aria-hidden="true" />}>
          {t("aiPage.export")}
        </ActionButton>
        <ActionButton type="button" size="sm" variant="danger" onClick={onClearMessages} aria-label={t("aiPage.clearMessagesTitle")} title={t("aiPage.clearMessagesTitle")} icon={<Trash2 size={15} aria-hidden="true" />}>
          {t("aiPage.clear")}
        </ActionButton>
      </div>
      <Menu
        label={t("aiPage.header.more")}
        trigger={<IconMore size={16} aria-hidden />}
        caret={false}
        align="end"
        variant="secondary"
        size="sm"
        className="lg:hidden"
        panelClassName="z-30 w-48"
      >
        <MenuItem icon={<Pencil size={14} aria-hidden />} onSelect={onRenameConv}>{t("aiPage.rename")}</MenuItem>
        <MenuItem icon={<Download size={14} aria-hidden />} onSelect={onExportConv}>{t("aiPage.export")}</MenuItem>
        <MenuSeparator />
        <MenuItem danger icon={<Trash2 size={14} aria-hidden />} onSelect={onClearMessages}>{t("aiPage.clear")}</MenuItem>
      </Menu>
    </header>
  );
}
