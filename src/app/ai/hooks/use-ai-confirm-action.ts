"use client";

/**
 * `useAiConfirmAction` — confirm-modal state + executor for the three
 * destructive flows on the AI page:
 *   - delete conversation
 *   - delete provider
 *   - clear messages
 *
 * Extracted from ai-client.tsx. The parent passes side-effect
 * callbacks (e.g. clear-active, refresh-list); this hook owns busy/
 * error/queued action and exposes the copy used by the page's ConfirmDialog.
 */
import { type ReactNode, useCallback, useState } from "react";

import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { getErrorMessage } from "@/lib/http/error-message";

export type AiConfirmAction =
  | { type: "delete-conversation"; id: string; title: string }
  | { type: "delete-provider"; id: string; name: string }
  | { type: "clear-messages" };

type Args = {
  activeConvId: string | null;
  activeConvProviderId: string | null | undefined;
  clearActiveConv: () => void;
  removeConversation: (id: string) => void;
  refreshConversations: () => Promise<void> | void;
  refreshProviders: () => Promise<void> | void;
  clearMessages: () => void;
};

export function useAiConfirmAction({
  activeConvId,
  activeConvProviderId,
  clearActiveConv,
  removeConversation,
  refreshConversations,
  refreshProviders,
  clearMessages,
}: Args) {
  const { t } = useI18n();
  const [action, setAction] = useState<AiConfirmAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const open = useCallback((next: AiConfirmAction) => {
    setError(null);
    setAction(next);
  }, []);
  const close = useCallback(() => {
    if (busy) return;
    setAction(null);
    setError(null);
  }, [busy]);

  const copy: {
    title: string;
    confirmLabel: string;
    description: ReactNode;
  } | null = (() => {
    if (!action) return null;
    if (action.type === "delete-conversation") {
      return {
        title: t("aiPage.deleteConvTitle"),
        confirmLabel: t("aiPage.confirmDelete"),
        // Through t(): String.replace would read "$&" or "$'" in a title as instructions.
        description: t("aiPage.deleteConvBody", { title: action.title }),
      };
    }
    if (action.type === "delete-provider") {
      return {
        title: t("aiPage.deleteProviderTitle"),
        confirmLabel: t("aiPage.confirmDelete"),
        description: t("aiPage.deleteProviderBody", { name: action.name }),
      };
    }
    return {
      title: t("aiPage.clearMessagesTitle"),
      confirmLabel: t("aiPage.confirmClear"),
      description: t("aiPage.clearMessagesBody"),
    };
  })();

  const run = useCallback(async () => {
    if (!action) return;
    setBusy(true);
    setError(null);
    try {
      if (action.type === "delete-conversation") {
        await api.delete(`/api/ai/conversations/${action.id}`);
        removeConversation(action.id);
        if (activeConvId === action.id) clearActiveConv();
        await refreshConversations();
      } else if (action.type === "delete-provider") {
        await api.delete(`/api/ai/providers/${action.id}`);
        if (activeConvProviderId === action.id) clearActiveConv();
        await refreshProviders();
        await refreshConversations();
      } else if (activeConvId) {
        await api.patch(`/api/ai/conversations/${activeConvId}`, { clearMessages: true });
        clearMessages();
      }
      setAction(null);
    } catch (e: unknown) {
      const fallback =
        action.type === "clear-messages"
          ? t("aiPage.clearFailedFallback")
          : t("aiPage.deleteFailedFallback");
      setError(getErrorMessage(e, fallback));
    } finally {
      setBusy(false);
    }
  }, [
    action,
    activeConvId,
    activeConvProviderId,
    clearActiveConv,
    removeConversation,
    refreshConversations,
    refreshProviders,
    clearMessages,
    t,
  ]);

  return { action, copy, busy, error, open, close, run };
}
