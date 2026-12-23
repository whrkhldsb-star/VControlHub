"use client";

/**
 * `useAiSendActions` — orchestrates the two "user-facing" actions the
 * AI page exposes on the input area + new-conversation toolbar:
 *   - `handleSend`: send the draft and append its user message once accepted.
 *   - `handleNewConv`: pick the default provider and POST a new
 *     conversation; if no providers exist, surface a toast + open the
 *     provider panel via the caller.
 *
 * Extracted from ai-client.tsx.
 */
import { type Dispatch, type SetStateAction, useCallback } from "react";

import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";

import type { ConvItem, FileAttachment, Message, Provider } from "../ai-types";
import type { SendArgs } from "./use-ai-chat-stream";
import type { ToastFn } from "@/components/toast-provider";
import { randomId } from "@/lib/ui/random-id";
import { useUnsentQuestion, type UnsentQuestion } from "./use-unsent-question";

export type NewConversationOptions = {
  /** Servers to pin at creation (a `/ai?server=<id>` deep link, or the quick start). */
  pinnedServerIds?: string[];
  /**
   * The tier to start in when it was chosen (the quick start): Manual or Auto. Full auto is never created directly —
   * the conversation starts in Manual and its confirmation dialog opens, which asks for the duration.
   */
  automationMode?: "ASSISTED" | "AUTO";
  /** The provider to talk to ("开始对话" right after adding one); the default provider otherwise. */
  providerId?: string;
};

export function useAiSendActions({
  activeConvId,
  owner,
  streaming,
  input,
  setInput,
  imageUrls,
  setImageUrls,
  fileAttachments,
  setFileAttachments,
  setMessages,
  sendMessage,
  providers,
  refreshConversations,
  upsertConversation,
  setActiveConvId,
  openProviderPanel,
  addToast,
  serverToolsByDefault = false,
  startingTier = "ASSISTED",
}: {
  activeConvId: string | null;
  owner: string | undefined;
  streaming: boolean;
  input: string;
  setInput: Dispatch<SetStateAction<string>>;
  imageUrls: string[];
  setImageUrls: Dispatch<SetStateAction<string[]>>;
  fileAttachments: FileAttachment[];
  setFileAttachments: Dispatch<SetStateAction<FileAttachment[]>>;
  setMessages: Dispatch<SetStateAction<Message[]>>;
  sendMessage: (args: SendArgs, onAccepted?: (messageId: string | null) => void, onUnsent?: (reason: string) => void) => Promise<void>;
  providers: Provider[];
  refreshConversations: () => Promise<void> | void;
  upsertConversation: (conversation: ConvItem) => void;
  setActiveConvId: (id: string | null) => void;
  openProviderPanel?: () => void;
  addToast: ToastFn;
  /** The account may use the server tools (`server:ssh`): a new conversation starts with them on. */
  serverToolsByDefault?: boolean;
  /** The tier it starts in unless one is chosen (`startingTier` in ai-automation-mode). */
  startingTier?: "ASSISTED" | "AUTO";
}) {
  const { t } = useI18n();
  const { current, remember, clear, edit } = useUnsentQuestion(owner, activeConvId, setInput);

  const handleSend = useCallback(async () => {
    if (!activeConvId || streaming) return;
    if (!input.trim() && fileAttachments.length === 0 && imageUrls.length === 0) return;
    const userMsg = input.trim() || t("aiPage.attachmentHint");
    const userImages = [...imageUrls];
    const userImageBase64 = fileAttachments
      .filter((f) => f.type !== "text" && f.base64Data)
      .map((f) => ({ mimeType: f.mimeType, data: f.base64Data! }));
    const userFiles = fileAttachments
      .filter((f) => f.type === "text")
      .map((f) => ({ name: f.name, content: f.content }));
    const userImagePreviews = fileAttachments
      .filter((f) => f.type === "image" && f.preview)
      .map((f) => f.preview!);


    const optimisticUser: Message = {
      id: `temp-${randomId()}`,
      conversationId: activeConvId,
      role: "user",
      content: userMsg,
      reasoningContent: null,
      imageUrls: JSON.stringify([...userImages, ...userImagePreviews]),
      model: null,
      inputTokens: null,
      outputTokens: null,
      latencyMs: null,
      createdAt: new Date().toISOString(),
    };

    await sendMessage({
      content: userMsg,
      imageUrls: userImages,
      imageBase64: userImageBase64,
      fileAttachments: userFiles,
    }, (messageId) => {
      clear();
      setInput((draft) => draft === input ? "" : draft);
      setImageUrls((draft) => draft === imageUrls ? [] : draft);
      setFileAttachments((draft) => draft === fileAttachments ? [] : draft);
      setMessages((prev) => [...prev, { ...optimisticUser, id: messageId ?? optimisticUser.id }]);
    }, (error) => {
      remember(userMsg, error, imageUrls.length > 0 || fileAttachments.length > 0);
      setImageUrls((draft) => draft.length ? draft : imageUrls);
      setFileAttachments((draft) => draft.length ? draft : fileAttachments);
    });
  }, [
    clear,
    remember,
    activeConvId,
    streaming,
    input,
    fileAttachments,
    imageUrls,
    sendMessage,
    setInput,
    setImageUrls,
    setFileAttachments,
    setMessages,
    t,
  ]);

  /**
   * Create a conversation with the default provider. For an account that may use them, the server tools are on
   * from the start, so the assistant does not answer a first "check my server" with "I have no tools" until a switch
   * in the settings is found. A server deep link (`/ai?server=<id>`) also passes the server to pin.
   */
  const handleNewConv = useCallback(async (options?: NewConversationOptions): Promise<string | null> => {
    const defaultProvider =
      (options?.providerId ? providers.find((p) => p.id === options.providerId && p.enabled) : undefined) ||
      providers.find((p) => p.isDefault && p.enabled) ||
      providers.find((p) => p.enabled);
    if (!defaultProvider) {
      addToast("error", t(openProviderPanel ? "aiPage.noProviderToast" : "aiPage.emptyNoProviderReadOnlyHint"));
      openProviderPanel?.();
      return null;
    }
    const pinnedServerIds = options?.pinnedServerIds?.filter(Boolean) ?? [];
    const automationMode = options?.automationMode ?? startingTier;
    try {
      const data = await api.post<{ conversation?: ConvItem }>("/api/ai/conversations", {
        providerId: defaultProvider.id,
        model: defaultProvider.defaultModel,
        ...(pinnedServerIds.length > 0
          ? { pinnedServerIds, hostingEnabled: true, automationMode }
          : serverToolsByDefault
            ? { hostingEnabled: true, automationMode }
            // Said explicitly: the server would otherwise decide by the account's permissions.
            : { hostingEnabled: false }),
      });
      if (data.conversation) {
        upsertConversation(data.conversation);
        setActiveConvId(data.conversation.id);
        await refreshConversations();
        return typeof data.conversation.id === "string" ? data.conversation.id : null;
      }
      return null;
    } catch (error) {
      // Conversation creation failed: the server's reason, or the plain label.
      addToast("error", getErrorMessage(error, t("aiPage.createConvFailed")));
      return null;
    }
  }, [
    providers,
    refreshConversations,
    upsertConversation,
    setActiveConvId,
    openProviderPanel,
    addToast,
    serverToolsByDefault,
    startingTier,
    t,
  ]);

  const unsent: Omit<UnsentQuestion, "retry"> | null = current && {
    question: current.question,
    error: current.error,
    draft: input,
    needsAttachments: current.hadAttachments && imageUrls.length === 0 && fileAttachments.length === 0,
    dismiss: clear,
  };
  return { handleSend, handleNewConv, unsent, clearUnsent: clear, edit };
}
