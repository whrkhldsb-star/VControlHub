import { useCallback, useRef, useState } from "react";

import type { ToastFn } from "@/components/toast-provider";
import { useI18n } from "@/lib/i18n/use-locale";
import { recoverChatDraft } from "../ai-retry";
import type { ModelCapabilities, Provider } from "../ai-types";
import type { useAiChatStream } from "./use-ai-chat-stream";
import { useAiSendActions } from "./use-ai-send-actions";
import type { UseConversationsResult } from "./use-conversations";
import { useFileAttachments } from "./use-file-attachments";

export function useAiComposer({
  workspace,
  stream,
  initialDraft,
  providers,
  openProviderPanel,
  currentModelCaps,
  serverToolsByDefault,
  startingTier,
  addToast,
}: {
  workspace: UseConversationsResult;
  stream: ReturnType<typeof useAiChatStream>;
  initialDraft: string;
  providers: Provider[];
  openProviderPanel?: () => void;
  currentModelCaps: ModelCapabilities;
  serverToolsByDefault: boolean;
  startingTier: "ASSISTED" | "AUTO";
  addToast: ToastFn;
}) {
  const { t } = useI18n();
  const { activeConv, activeConvId, messages, setMessages, refreshConversations, setActiveConvId } = workspace;
  const { sendMessage, streaming, lastRequest } = stream;
  const [input, setInput] = useState(initialDraft);
  const [imageUrls, setImageUrls] = useState<string[]>([]);
  const [imageUrlInput, setImageUrlInput] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const files = useFileAttachments({
    currentModelCaps,
    modelName: activeConv?.model,
    enableVision: activeConv?.enableVision,
    providerType: activeConv?.provider?.type,
    onReject: (msg) => addToast("error", msg),
    t,
  });
  const { fileAttachments, setFileAttachments, clearAttachments } = files;

  // A pending prefill (example chip / ?q= deep link) is applied AFTER the
  // clears so conversation creation can't wipe it.
  const pendingDraftRef = useRef<string | null>(initialDraft || null);
  const resetDraft = useCallback(() => {
    setInput("");
    setImageUrls([]);
    setImageUrlInput("");
    // Also drops reads still running for the conversation left behind.
    clearAttachments();
    if (pendingDraftRef.current) {
      const draft = pendingDraftRef.current;
      pendingDraftRef.current = null;
      setInput(draft);
    }
  }, [clearAttachments]);

  /* ── Send + new-conversation ───────────────────────────────── */
  const { handleSend: sendDraft, handleNewConv, unsent, clearUnsent, edit } = useAiSendActions({
    activeConvId,
    owner: activeConv?.createdBy,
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
    upsertConversation: workspace.upsertConversation,
    setActiveConvId,
    openProviderPanel,
    addToast,
    serverToolsByDefault,
    startingTier,
  });

  const composerDirty = Boolean(input.trim() || imageUrls.length > 0 || fileAttachments.length > 0);

  /** Re-send the latest user turn (regenerate / retry after an error bubble).
   *  The server appends a fresh assistant reply; history stays intact. */
  const handleRegenerate = useCallback(() => {
    if (!activeConvId || streaming) return;
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    if (!lastUser) return;
    const saved = lastRequest.current;
    if (saved?.conversationId === activeConvId && saved.messageId === lastUser.id) {
      void sendMessage(saved.args);
      return;
    }
    const recovered = recoverChatDraft(lastUser);
    if (recovered.needsFiles) {
      if (composerDirty) {
        addToast("info", t("aiPage.keepDraftBeforeRegenerate"));
        textareaRef.current?.focus();
        return;
      }
      setInput(recovered.args.content);
      setImageUrls(recovered.args.imageUrls);
      setFileAttachments(recovered.args.fileAttachments.map((file) => ({ ...file, type: "text", mimeType: "text/plain" })));
      addToast("info", t("aiPage.reselectLocalAttachments"));
      fileInputRef.current?.click();
      return;
    }
    void sendMessage(recovered.args);
  }, [activeConvId, streaming, messages, sendMessage, lastRequest, setFileAttachments, addToast, t, composerDirty, textareaRef]);

  /** `start` opens the conversation an example lands in when none is open; without one it starts with the defaults. */
  const handleExample = (prompt: string, start: () => unknown = () => handleNewConv()) => {
    pendingDraftRef.current = prompt;
    if (activeConvId) {
      setInput(prompt);
      pendingDraftRef.current = null;
      textareaRef.current?.focus();
    } else {
      void start();
    }
  };

  return {
    unsent, clearUnsent,
    resetDraft,
    composerDirty,
    sendDraft,
    handleNewConv,
    handleExample,
    handleRegenerate,
    handleDrop: files.handleDrop,
    handleDragOver: files.handleDragOver,
    previewProps: {
      imageUrls, setImageUrls, imageUrlInput, setImageUrlInput, fileAttachments, setFileAttachments,
    },
    inputProps: {
      input,
      setInput: edit,
      imageUrls,
      streaming,
      currentModelCaps,
      textareaRef,
      fileInputRef,
      fileAttachmentsState: { ...files, clearAttachments: () => setFileAttachments([]) },
      handleStopGeneration: stream.stopGeneration,
    },
  };
}
