"use client";

/**
 * Empty-state panel for the AI chat surface.
 *
 * Renders when no `activeConv` is selected. Two variants:
 *   - no providers configured → CTA opens the provider panel.
 *   - providers exist         → CTA creates a new conversation. For an account that may use the server tools, a
 *     quick start picks the server to work on and the working tier first, so "start a chat about this server in
 *     Auto" is one click instead of a new chat, a pin, a mode switch and a confirmation.
 */
import { useState } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { ActionButton } from "@/components/action-button";
import { Plus } from "@/components/icons";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

import { Chip, SegmentedControl } from "@/components/ui-primitives";
import { type AiCapabilities, type AutomationMode, AUTOMATION_TIERS, DEFAULT_AI_CAPABILITIES, modeLockReason } from "./ai-automation-mode";
import { modeHint } from "./ai-mode-switcher";
import type { AiServerOption, SlashCommandId } from "./ai-types";

/** Servers listed in the quick start's picker; the pinned-server picker in the conversation searches the rest. */
const QUICK_START_SERVER_LIMIT = 200;

export type QuickStartChoice = { serverId: string | null; mode: AutomationMode };

type Props = {
  hasProviders: boolean;
  /** The conversation sidebar is open, and its title is the page's heading. */
  sidebarShown: boolean;
  onOpenProviders?: () => void;
  onNewConv: () => void;
  onOpenSidebar: () => void;
  /** Prefills the composer, in a conversation that starts with the choice the quick start shows (if it shows one). */
  onExample?: (prompt: string, choice?: QuickStartChoice) => void;
  /** Start a conversation on a server, in a tier (offered when the account may use the server tools). */
  onQuickStart?: (choice: QuickStartChoice) => void;
  /** Servers the quick start may pin (`server:read`). */
  servers?: AiServerOption[];
  capabilities?: AiCapabilities;
  /** The tier the quick start offers first (`startingTier` in ai-automation-mode). */
  startingTier?: "ASSISTED" | "AUTO";
};

/** Example prompts shown once a provider exists — they double as the
 *  capability advertisement (ops tools are this assistant's differentiator).
 *  Each id reuses the slash command's label and composer text. */
const EXAMPLE_IDS: readonly SlashCommandId[] = ["status", "logs", "disk", "traffic", "cmd"];

export function AiEmptyState({
  hasProviders,
  sidebarShown,
  onOpenProviders,
  onNewConv,
  onOpenSidebar,
  onExample,
  onQuickStart,
  servers = [],
  capabilities = DEFAULT_AI_CAPABILITIES,
  startingTier = "ASSISTED",
}: Props) {
  const { t } = useI18n();
  const exampleLabel = (id: string) => {
    const key = `aiPage.slash.${id}`;
    const translated = t(key);
    return translated === key ? id : translated;
  };
  // One server: it is the one to work on. Several: the first is preselected only when there is no other choice.
  const [serverId, setServerId] = useState<string>(() => (servers.length === 1 ? servers[0]!.id : ""));
  const [selection, setMode] = useState<AutomationMode>(startingTier);
  const mode = modeLockReason(selection, capabilities) ? "ASSISTED" : selection;
  const quickStart = Boolean(onQuickStart) && capabilities.canUseServerTools === true;
  const choice = quickStart ? { serverId: serverId || null, mode } : undefined;
  const pickable = capabilities.canReadServers ? servers.slice(0, QUICK_START_SERVER_LIMIT) : [];
  return (
    // Centred by the card's own margins: `justify-center` would put the top of a card taller than the screen out of reach.
    <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-4 py-6 text-center text-[var(--text-muted)] sm:px-6">
      <div data-card className="p-0 my-auto w-full max-w-lg px-5 py-6 sm:p-8">
        <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--accent)]">
          <svg
            className="h-7 w-7 opacity-80"
            fill="none"
            stroke="currentColor"
            width="24" height="24" viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M9.75 3.104v5.714a2.25 2.25 0 01-.659 1.591L5 14.5M9.75 3.104c-.251.023-.501.09-.75.202-.25.112-.499.268-.75.468M9.75 3.104c.251.023.501.09.75.202.25.112.499.268.75.468M5 14.5l-1.43 1.43a2.25 2.25 0 01-3.182 0l-.03-.03a2.25 2.25 0 010-3.182L5 14.5zm0 0l6.25-6.25"
            />
          </svg>
        </div>
        {/* The page is the AI assistant, and what it lacks is said under that heading: the sidebar's title
            names the page, and while the sidebar is closed (phones) this one does. */}
        {!sidebarShown && <h1 className="sr-only">{t("aiPage.sidebarTitle")}</h1>}
        {!hasProviders ? (
          <>
            <h2 className="ui-title-page">
              {t("aiPage.emptyNoProvider")}
            </h2>
            {onOpenProviders ? (
              <>
                <p className="mt-3 text-sm leading-6 text-[var(--text-muted)]">
                  {t("aiPage.emptyNoProviderHint")}
                </p>
                <ActionButton variant="primary"
                  onClick={onOpenProviders}
                  className="mt-5"
                >
                  {t("aiPage.configProviders")}
                </ActionButton>
              </>
            ) : (
              <p className="mt-3 text-sm leading-6 text-[var(--text-muted)]">
                {t("aiPage.emptyNoProviderReadOnlyHint")}
              </p>
            )}
          </>
        ) : (
          <>
            <h2 className="ui-title-page mb-4">{t("aiPage.emptySelectConv")}</h2>
            <p className="mb-4 text-xs leading-5 text-[var(--text-muted)]">{t("aiPage.capabilityHint")}</p>
            {quickStart ? (
              <div data-ai-quick-start="" className="mb-4 space-y-2 text-left">
                <p className="ui-label">{t("aiPage.quickStart.title")}</p>
                {pickable.length > 0 ? (
                  <select
                    aria-label={t("aiPage.quickStart.server")}
                    value={serverId}
                    onChange={(event) => setServerId(event.target.value)}
                    className={cn(UI_INPUT, "w-full text-sm")}
                  >
                    <option value="">{t("aiPage.quickStart.anyServer")}</option>
                    {pickable.map((server) => (
                      <option key={server.id} value={server.id}>{t("aiPage.quickStart.serverOption", { name: server.name, host: server.host })}</option>
                    ))}
                  </select>
                ) : null}
                <SegmentedControl
                  ariaLabel={t("aiPage.quickStart.mode")}
                  value={mode}
                  onChange={setMode}
                  size="sm"
                  block
                  options={AUTOMATION_TIERS.map((tier) => ({
                    value: tier,
                    label: t(`aiPage.mode.${tier}.label`),
                    disabled: modeLockReason(tier, capabilities) !== null,
                    title: modeHint(t, tier, capabilities),
                    tone: tier === "FULL_AUTO" ? "danger" as const : tier === "AUTO" ? "warning" as const : undefined,
                  }))}
                />
                <p className="text-xs leading-5 text-[var(--text-muted)]">{modeHint(t, mode, capabilities)}</p>
              </div>
            ) : null}
            {onExample && (
              <div className="mb-4 flex flex-wrap justify-center gap-2">
                {EXAMPLE_IDS.map((id) => (
                  <Chip
                    key={id}
                    onClick={() => onExample(t(`aiPage.slashPrompt.${id}`), choice)}
                  >
                    {exampleLabel(id)}
                  </Chip>
                ))}
              </div>
            )}
            <div className="flex flex-col justify-center gap-2 sm:flex-row">
              <ActionButton variant="secondary" onClick={onOpenSidebar}>
                {t("aiPage.openConversations")}
              </ActionButton>
              {choice ? (
                <ActionButton
                  icon={<Plus size={16} aria-hidden />}
                  variant="primary"
                  data-quick-start-submit=""
                  onClick={() => onQuickStart?.(choice)}
                >
                  {t("aiPage.quickStart.start")}
                </ActionButton>
              ) : (
                <ActionButton icon={<Plus size={16} aria-hidden />} variant="primary" onClick={onNewConv}>
                  {t("aiPage.newConversation")}
                </ActionButton>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
