"use client";

import { useState } from "react";

import type { ConvItem } from "./ai-types";
import { EmptyState } from "@/components/page-shell";
import { useI18n } from "@/lib/i18n/use-locale";
import { ActionButton } from "@/components/action-button";
import { Plus } from "@/components/icons";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

interface SidebarProps {
  showSidebar: boolean;
  conversations: ConvItem[];
  activeConvId: string | null;
  /** No conversation is open: the sidebar's title is the page's heading. An open conversation is headed by its own title. */
  namesPage: boolean;
  onNewConv: () => void;
  onSelectConv: (id: string) => void;
  onDeleteConv: (id: string) => void;
  onToggleSidebar: (v: boolean) => void;
  onToggleProviders?: () => void;
}

export function AiSidebar({
  showSidebar,
  conversations,
  activeConvId,
  namesPage,
  onNewConv,
  onSelectConv,
  onDeleteConv,
  onToggleSidebar,
  onToggleProviders,
}: SidebarProps) {
  const { t } = useI18n();
  const Title = namesPage ? "h1" : "h2";
  // On phones the list is a drawer over the chat: opening or starting a conversation closes it.
  const closeDrawer = () => {
    if (window.matchMedia?.("(max-width: 767px)").matches) onToggleSidebar(false);
  };
  // Client-side title filter — conversation counts here are personal-scale,
  // no server round-trip needed.
  const [filter, setFilter] = useState("");
  const filterNorm = filter.trim().toLowerCase();
  const visibleConversations = filterNorm
    ? conversations.filter((conv) => conv.title.toLowerCase().includes(filterNorm))
    : conversations;
  return (
    <>
      {/* Phones: a drawer over the page (out of the flow, so the chat never moves), above the shell's top bar and
          navigation (z-30) and below dialogs, with a backdrop that closes it. */}
      {showSidebar && (
        <div
          aria-hidden="true"
          data-ai-sidebar-backdrop=""
          className="fixed inset-0 z-40 bg-[var(--overlay)] max-md:block hidden"
          onClick={() => onToggleSidebar(false)}
        />
      )}
      {showSidebar && (
        <div
          data-ai-sidebar=""
          onKeyDown={(event) => {
            if (event.key === "Escape" && window.matchMedia?.("(max-width: 767px)").matches) onToggleSidebar(false);
          }}
          className="flex w-64 min-h-0 flex-shrink-0 flex-col border-r border-[var(--border)] bg-[color-mix(in_srgb,var(--surface)_96%,transparent)] max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-50 max-md:w-[min(18rem,86vw)] max-md:bg-[var(--surface)] max-md:pb-[env(safe-area-inset-bottom)] max-md:pt-[env(safe-area-inset-top)]"
        >
          {/* Header */}
          <div className="flex items-center justify-between border-b border-[var(--border)] px-4 py-3">
            <div>
              <p className="text-xs font-semibold text-[var(--accent)]">AI</p>
              <Title className="ui-title-section">{t("aiPage.sidebarTitle")}</Title>
            </div>
            <ActionButton icon={<Plus size={16} aria-hidden />} size="sm" variant="primary"
              onClick={() => {
                onNewConv();
                closeDrawer();
              }}
            >
              {t("aiPage.newConversation")}
            </ActionButton>
          </div>

          {/* Conversation search */}
          <div className="border-b border-[var(--border-subtle)] px-2 py-2">
            <div className="relative">
              <svg className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" fill="none" stroke="currentColor" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35M17 11a6 6 0 11-12 0 6 6 0 0112 0z" />
              </svg>
              <input
                type="search"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder={t("aiPage.searchConversations")}
                aria-label={t("aiPage.searchConversations")}
                className={cn(UI_INPUT, "w-full pl-8 pr-2.5 text-xs")}
              />
            </div>
          </div>

          {/* Conversation list */}
          <div className="flex-1 space-y-0.5 overflow-y-auto px-2 py-2">
            {visibleConversations.length === 0 && (
              <EmptyState>{filterNorm ? t("aiPage.searchNoMatch") : t("aiPage.emptyConversations")}</EmptyState>
            )}
            {visibleConversations.map((conv) => (
              <div
                key={conv.id}
                className={`group flex items-center gap-2 rounded-xl px-3 py-2 transition ${
                  activeConvId === conv.id
                    ? "border border-[var(--accent-border)] bg-[var(--accent-bg)] text-[var(--accent)]"
                    : "border border-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
 }`}
              >
                <button type="button" aria-pressed={activeConvId === conv.id}
                  className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left"
                  onClick={() => {
                    onSelectConv(conv.id);
                    closeDrawer();
                  }}
                >
                <svg className="h-4 w-4 flex-shrink-0 opacity-50" fill="none" stroke="currentColor" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
                </svg>
                <span className="flex-1 truncate text-sm font-medium">{conv.title}</span>
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteConv(conv.id);
                  }}
                  aria-label={t("aiPage.deleteConversationAria", { title: conv.title })}
                  className="min-h-11 min-w-11 text-[var(--danger)]/60 opacity-100 transition sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 hover:text-[var(--danger)]"
                >
                  <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
            ))}
          </div>

          {/* Bottom actions */}
          <div className="space-y-1 border-t border-[var(--border)] p-2">
            {onToggleProviders && <button type="button"
              onClick={onToggleProviders}
              className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            >
              <svg className="h-4 w-4" fill="none" stroke="currentColor" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.857L8 16H6v2H4v2H2v-2.586l7.44-7.44A6 6 0 0121 9z" />
              </svg>
              {t("aiPage.providerManagement")}
            </button>}
            <button
              type="button"
              onClick={() => onToggleSidebar(false)}
              className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] lg:hidden"
            >
              <svg className="h-4 w-4" fill="none" stroke="currentColor" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M11 19l-7-7 7-7m8 14l-7-7 7-7" />
              </svg>
              {t("aiPage.collapseSidebar")}
            </button>
          </div>
        </div>
      )}

    </>
  );
}
