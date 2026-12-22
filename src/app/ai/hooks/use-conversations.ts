"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isUntitledConversation } from "@/lib/ai/conversation-title";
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
  const [reloadTick, setReloadTick] = useState(0);

  const activeConv =
    conversations.find((c) => c.id === activeConvId) ?? null;

  // Fetch the conversation (with its messages) whenever the active id
  // changes. Clear immediately so conversation A never paints under B.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- activeConvId 切换时同步清空消息列表,避免旧会话残留闪烁
    setMessages([]);
    setMessagesLoaded(false);
    setMessagesError(null);
    if (!activeConvId) {
      return;
    }
    let cancelled = false;
    const version = messageVersion.current;
    api.get<ConversationPage>(
      `/api/ai/conversations/${activeConvId}`,
    )
      .then((data) => {
        if (cancelled || version !== messageVersion.current) return;
        if (data.conversation?.messages) setMessages(data.conversation.messages);
        setMessagesLoaded(true);
      })
      .catch((error: unknown) => {
        // The list stays empty, and the page says why: swallowed, the failure looked like a conversation in
        // which nothing had been said yet.
        if (!cancelled && version === messageVersion.current) setMessagesError(error ?? new Error("load failed"));
      });
    return () => {
      cancelled = true;
    };
  }, [activeConvId, reloadTick, setMessages]);

  const retryMessages = useCallback(() => setReloadTick((tick) => tick + 1), []);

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
