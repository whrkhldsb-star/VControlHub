"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isUntitledConversation } from "@/lib/ai/conversation-title";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ConvItem, ConversationPage, Message } from "../ai-types";

export type UseConversationsInput = {
  initialConversations: ConvItem[];
  initialActiveConvId?: string | null;
};

export type UseConversationsResult = {
  conversations: ConvItem[];
  activeConvId: string | null;
  setActiveConvId: (id: string | null) => void;
  activeConv: ConvItem | null;
  messages: Message[];
  /** The active conversation's history arrived: an empty `messages` then means that nothing was said in it. */
  messagesLoaded: boolean;
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  /** What went wrong loading the active conversation's history; null while it is fine. */
  messagesError: unknown;
  /** Load the active conversation's history again. */
  retryMessages: () => void;
  refreshConversations: () => Promise<void>;
  /** Apply a conversation as a PATCH returned it, without reading the whole list again. */
  upsertConversation: (conversation: ConvItem) => void;
  removeConversation: (id: string) => void;
};

/**
 * Centralises the conversation/message state and the data fetches that
 * go with it: the initial conversation list, the active conversation id,
 * the per-conversation message list, the auto-derived `activeConv`, the
 * refresh callback, and the auto-title helper that names a fresh
 * conversation after its first user message.
 *
 * The owning component is still responsible for `setMessages` writes
 * during streaming / optimistic updates — those need direct access to
 * the local list — but the source-of-truth fetch (refreshing the
 * conversation list, fetching messages for the active conversation)
 * lives here so the chat client does not have to know the API paths.
 */
export function useConversations({
  initialConversations,
  initialActiveConvId = null,
}: UseConversationsInput): UseConversationsResult {
  const { t } = useI18n();
  const [stored, setConversations] = useState<ConvItem[]>(
    initialConversations,
  );
  const conversations = useMemo(
    () => stored.map((conv) => isUntitledConversation(conv.title) ? { ...conv, title: t("aiPage.untitledConversation"), untitled: true } : conv),
    [stored, t],
  );
  const [activeConvId, setActiveConvId] = useState<string | null>(initialActiveConvId);
  const [messages, writeMessages] = useState<Message[]>([]);
  const messageVersion = useRef(0);
  const setMessages: React.Dispatch<React.SetStateAction<Message[]>> = useCallback((value) => {
    messageVersion.current++;
    writeMessages(value);
  }, []);
  const [messagesLoaded, setMessagesLoaded] = useState(false);
  const [messagesError, setMessagesError] = useState<unknown>(null);
  const historyVersion = useRef(0);

  const activeConv =
    conversations.find((c) => c.id === activeConvId) ?? null;

  const clearHistory = useCallback(() => {
    setMessages([]);
    setMessagesLoaded(false);
    setMessagesError(null);
  }, [setMessages]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a different conversation starts with its own transcript
    clearHistory();
  }, [activeConvId, clearHistory]);

  const { reload: reloadHistory } = useApiResource({
    key: activeConvId,
    fetcher: (signal) => {
      historyVersion.current = messageVersion.current;
      return api.get<ConversationPage>(`/api/ai/conversations/${activeConvId}`, { signal });
    },
    onSuccess: (data) => {
      // A streamed or optimistic message may have arrived after this history was requested.
      if (historyVersion.current !== messageVersion.current) return;
      if (data.conversation?.messages) setMessages(data.conversation.messages);
      setMessagesLoaded(true);
    },
    onError: (error) => {
      if (historyVersion.current === messageVersion.current) setMessagesError(error ?? new Error("load failed"));
    },
  });

  const retryMessages = useCallback(() => {
    clearHistory();
    void reloadHistory();
  }, [clearHistory, reloadHistory]);

  const listRevision = useRef(0);
  const refreshConversations = useCallback(async () => {
    const revision = ++listRevision.current;
    const data = await api.get<{ conversations?: ConvItem[] }>(
      "/api/ai/conversations",
    );
    if (revision === listRevision.current && data.conversations) setConversations(data.conversations);
  }, []);

  const removeConversation = useCallback((id: string) => {
    listRevision.current++;
    setConversations(current => current.filter(row => row.id !== id));
  }, []);

  const upsertConversation = useCallback((conversation: ConvItem) => {
    listRevision.current++;
    setConversations((prev) =>
      prev.some((item) => item.id === conversation.id)
        ? prev.map((item) => (item.id === conversation.id ? { ...item, ...conversation } : item))
        : [conversation, ...prev],
    );
  }, []);

  return {
    conversations,
    activeConvId,
    setActiveConvId,
    activeConv,
    messages,
    messagesLoaded,
    setMessages,
    messagesError,
    retryMessages,
    refreshConversations,
    upsertConversation,
    removeConversation,
  };
}
