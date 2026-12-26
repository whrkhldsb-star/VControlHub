"use client";

import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { api, apiRequest } from "@/lib/http/api-client";
import { isAbortError } from "@/lib/errors/adapters";
import { useI18n } from "@/lib/i18n/use-locale";
import { streamErrorMessage } from "../ai-stream-error";
import type {
  ConvItem,
  ConversationPage,
  Message,
  StreamStep,
  ToolApprovalNeeded,
} from "../ai-types";
import type { ToastFn } from "@/components/toast-provider";
import { CHAT_REQUEST_MAX_BODY_BYTES, chatRequestSchema } from "@/lib/ai/schema";
import { mergeTranscriptAfterError, partialStreamMessage, readSavedMessages } from "./ai-stream-transcript";
import { readChatFrames, type IncompleteReply, type ToolExecutionEvent } from "./ai-stream-frames";
import { useAiApprovals } from "./use-ai-approvals";
import { readAfterStop, withStoppedReplies } from "./stopped-replies";

export {
  approvalFromFrame,
  toolExecutionStepUpdate,
  toolResultStepUpdate,
  upsertStreamStep,
  type ToolExecutionEvent,
} from "./ai-stream-frames";
export { mergeTranscriptAfterError } from "./ai-stream-transcript";
export type { ApprovalDecisionOptions, ApprovalOutcome } from "./use-ai-approvals";

/** How a stream ended, for whoever follows the actions it started. */
export type StreamEndEvent = {
  conversationId: string;
  kind: "chat" | "continue";
  outcome: "done" | "error" | "aborted";
};

type Args = {
  activeConv: ConvItem | null;
  activeConvId: string | null;
  setMessages: Dispatch<SetStateAction<Message[]>>;
  refreshConversations: () => Promise<void> | void;
  addToast: ToastFn;
  /** Every `tool_execution` frame of the conversation that is open. */
  onToolExecution?: (event: ToolExecutionEvent) => void;
  /** After a stream of the conversation that is open ends, however it ended. */
  onStreamEnd?: (event: StreamEndEvent) => void;
};

export type SendArgs = {
  requireManualApproval?: true;
  content: string;
  imageUrls: string[];
  imageBase64: { mimeType: string; data: string }[];
  fileAttachments: { name: string; content: string }[];
};

type StreamInput = {
  kind: "chat" | "continue";
  convIdAtSend: string;
  request: (signal: AbortSignal) => Promise<Response>;
  args?: SendArgs;
  onAccepted?: (messageId: string | null) => void;
  onUnsent?: (reason: string) => void;
};

function useStreamSession({
  activeConv, activeConvId, setMessages, addToast, onToolExecution, onStreamEnd,
}: Args) {
  const { t } = useI18n();
  const activeConvIdRef = useRef(activeConvId);
  const [streaming, setStreaming] = useState(false);
  const [streamContent, setStreamContent] = useState("");
  const [streamReasoning, setStreamReasoning] = useState("");
  // The answer's tool calls, apart from its text: appended to the text, they were glued to it ("…⚡ 执行：x…✅ 操作执行成功")
  // and wiped by the next chunk, which set the text again.
  const [streamSteps, setStreamSteps] = useState<StreamStep[]>([]);
  // The tools of a round are done and the model is writing its answer (a `progress` frame): said under the steps,
  // so a long follow-up is not a silent page.
  const [streamWriting, setStreamWriting] = useState(false);
  const generation = useRef(0);
  const failedRequest = useRef<{
    kind: "chat" | "continue"; conversationId: string; errorMessageId: string; args?: SendArgs; onAccepted?: (messageId: string | null) => void;
  } | null>(null);
  const lastRequest = useRef<{ conversationId: string; messageId: string | null; args: SendArgs } | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const interruptionIdRef = useRef<string | null>(null);
  const callbacksRef = useRef({ onToolExecution, onStreamEnd });

  useEffect(() => {
    callbacksRef.current = { onToolExecution, onStreamEnd };
  }, [onToolExecution, onStreamEnd]);

  const invalidateGeneration = useCallback(() => {
    generation.current++;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
  }, []);

  useEffect(() => {
    activeConvIdRef.current = activeConvId;
    failedRequest.current = null;
    lastRequest.current = null;
    return invalidateGeneration;
  }, [activeConvId, invalidateGeneration]);

  const refreshActiveMessages = useCallback(async () => {
    if (!activeConvId) return;
    const convId = activeConvId;
    const version = generation.current;
    const data = await api.get<ConversationPage>(`/api/ai/conversations/${convId}`);
    if (convId !== activeConvIdRef.current || version !== generation.current) return;
    if (data.conversation?.messages) setMessages((prev) => withStoppedReplies(data.conversation.messages, prev));
  }, [activeConvId, setMessages]);

  const {
    pendingApprovals, setPendingApprovals, approvalBusyById, decidedActionIds, unconfirmableIds, decideApproval, resetApprovals,
  } = useAiApprovals(activeConvId, addToast, refreshActiveMessages);

  const resetBubble = useCallback((streaming: boolean) => {
    setStreaming(streaming);
    setStreamContent("");
    setStreamReasoning("");
    setStreamSteps([]);
    setStreamWriting(false);
  }, []);

  // Abort in-flight SSE and clear ephemeral stream/approval UI when the
  // user switches conversations (prevents cross-chat content flash).
  useEffect(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- another conversation starts with an empty bubble
    resetBubble(false);
    resetApprovals();
  }, [activeConvId, resetApprovals, resetBubble]);

  const resetStream = useCallback(() => {
    invalidateGeneration();
    resetBubble(false);
  }, [invalidateGeneration, resetBubble]);

  const clearConversationStream = useCallback(() => {
    resetStream();
    failedRequest.current = null;
    lastRequest.current = null;
    setPendingApprovals([]);
  }, [resetStream, setPendingApprovals]);

  const stopGeneration = useCallback(() => {
    const id = interruptionIdRef.current;
    resetStream();
    if (!activeConvId) return;
    const version = generation.current;
    const current = () => activeConvId === activeConvIdRef.current && version === generation.current;
    const preview = partialStreamMessage(activeConvId, activeConv?.model ?? null, {
      content: streamContent, reasoning: streamReasoning,
    });
    if (id && preview) {
      setMessages((prev) => [...prev, { ...preview, id, stoppedHere: true, interrupted: true }]);
    }
    void readAfterStop(activeConvId, preview ? id : null, current).then((saved) => {
      if (current() && saved) setMessages((prev) => withStoppedReplies(saved, prev));
    }).catch(() => {
      if (!current()) return;
      if (id) setMessages((prev) => prev.filter((message) => message.id !== id));
      addToast("error", t("aiPage.stopRefreshFailed"));
    });
  }, [activeConvId, activeConv?.model, addToast, resetStream, setMessages, streamContent, streamReasoning, t]);

  const beginStream = useCallback(({ kind, convIdAtSend, args, onAccepted }: StreamInput) => {
    const version = ++generation.current;
    const current = () => generation.current === version && activeConvIdRef.current === convIdAtSend;
    const abortController = new AbortController();
    interruptionIdRef.current = null;
    abortControllerRef.current = abortController;
    resetBubble(true);
    return {
      abortController,
      current,
      accept(response: Response) {
        interruptionIdRef.current = response.headers?.get("X-AI-Interruption-Id") ?? null;
        failedRequest.current = null;
        if (kind === "chat" && args) {
          const messageId = response.headers?.get("X-AI-User-Message-Id") ?? null;
          lastRequest.current = { conversationId: convIdAtSend, messageId, args };
          onAccepted?.(messageId);
        }
      },
      close() {
        resetBubble(false);
        abortControllerRef.current = null;
      },
      fail(errorMessageId: string, accepted: boolean) {
        failedRequest.current = kind === "chat"
          ? { kind, conversationId: convIdAtSend, errorMessageId, args, onAccepted: accepted ? undefined : onAccepted }
          : { kind, conversationId: convIdAtSend, errorMessageId };
      },
    };
  }, [resetBubble]);

  return {
    streaming, streamContent, streamReasoning, streamSteps, streamWriting,
    pendingApprovals, setPendingApprovals, approvalBusyById, decidedActionIds, unconfirmableIds,
    clearConversationStream, stopGeneration, decideApproval, refreshActiveMessages,
    generation, activeConvIdRef, abortControllerRef, failedRequest, lastRequest, callbacksRef,
    beginStream, setStreamContent, setStreamReasoning, setStreamWriting, setStreamSteps,
  };
}

function useStreamRunner(args: Args) {
  const { activeConv, setMessages, refreshConversations, addToast } = args;
  const session = useStreamSession(args);
  const { t } = useI18n();
  const {
    beginStream, activeConvIdRef, lastRequest, callbacksRef,
    setStreamContent, setStreamReasoning, setStreamWriting, setStreamSteps, setPendingApprovals,
  } = session;
  /**
   * Reads one SSE response into the stream bubble, then into the transcript. Shared by a new turn and by a
   * continuation: the frames are the same, and so are the failure rules (always visible, never in another chat).
   */
  const runStream = useCallback(
    async (input: StreamInput) => {
      const { kind, convIdAtSend } = input;
      const { current, abortController, accept, close, fail } = beginStream(input);
      // Preserve failures in the transcript before finally clears the stream bubble.
      let terminalError: string | null = null;
      // A continuation refused because an action is still open: said once, not written into the transcript.
      let busyNotice = false;
      let accepted = false;
      let completedSuccessfully = false;
      let aborted = false;
      // What arrived before a response that ended without "done" or "error".
      let incomplete: IncompleteReply | null = null;

      try {
        const response = await input.request(abortController.signal);
        if (!response.ok) {
          const err = await response
            .json()
            .catch(() => ({ error: t("aiPage.requestFailed") }));
          if (kind === "continue" && response.status === 409) {
            busyNotice = true;
            return;
          }
          terminalError =
            (typeof err.error === "string" && err.error) ||
            (typeof err.message === "string" && err.message) ||
            t(kind === "continue" ? "aiPage.continue.failed" : "aiPage.requestFailed");
          return;
        }
        if (!current()) return;
        accepted = true;
        accept(response);
        const reader = response.body?.getReader();
        if (!reader) {
          terminalError = t("aiPage.requestFailed");
          return;
        }
        await readChatFrames(reader, {
          convIdAtSend,
          model: activeConv?.model || null,
          t,
          current,
          setStreamContent,
          setStreamReasoning,
          setStreamWriting,
          setStreamSteps,
          setPendingApprovals,
          onToolExecution: (event) => callbacksRef.current.onToolExecution?.(event),
          onDone: (assistantMsg) => {
            completedSuccessfully = true;
            if (convIdAtSend === activeConvIdRef.current) {
              setMessages((prev) => [...prev, assistantMsg]);
            }
          },
          onError: (error, partial) => {
            terminalError = error;
            incomplete = partial;
          },
        });
      } catch (err: unknown) {
        if (isAbortError(err)) {
          aborted = true;
        } else {
          terminalError = t("aiPage.networkError");
        }
      } finally {
        if (current()) {
          close();
          // Drop all transcript writes if the user switched conversations mid-stream.
          if (busyNotice) {
            addToast("info", t("aiPage.continue.busy"));
          } else if (terminalError) {
            const partial = partialStreamMessage(convIdAtSend, activeConv?.model || null, incomplete);
            const errorMsg = streamErrorMessage({ conversationId: convIdAtSend, text: terminalError, model: activeConv?.model || null });
            fail(errorMsg.id, accepted);
            // The server may have saved steps of this turn before it failed (tool calls, their results, a first
            // reply): read the transcript again so they stay on screen, then the error under them. Only a
            // request the server accepted can have saved anything.
            const serverMessages = accepted ? await readSavedMessages(convIdAtSend) : null;
            if (current()) {
              const sentId = accepted ? lastRequest.current?.messageId : null;
              const missing = sentId && serverMessages && !serverMessages.some((message) => message.id === sentId);
              if (input.onUnsent && (!accepted || missing)) {
                if (serverMessages) setMessages((prev) => withStoppedReplies(serverMessages, prev));
                input.onUnsent(terminalError);
              } else if (serverMessages) {
                setMessages((prev) => mergeTranscriptAfterError(withStoppedReplies(serverMessages, prev), partial, errorMsg));
              } else {
                setMessages((prev) => [...prev, ...(partial ? [partial] : []), errorMsg]);
              }
              addToast("error", terminalError);
            }
          } else if (completedSuccessfully || aborted) {
            try {
              const data = await api.get<ConversationPage>(`/api/ai/conversations/${convIdAtSend}`);
              // Checked again after the read: a switch during it must not
              // put this chat's transcript under the one now open.
              if (current() && data.conversation?.messages)
                setMessages((prev) => withStoppedReplies(data.conversation.messages, prev));
            } catch {
              // Keep the local transcript, but tell the user the server copy may lag.
              if (current()) addToast("error", t("aiPage.refreshMessagesFailed"));
            }
          }
          if (current()) {
            callbacksRef.current.onStreamEnd?.({
              conversationId: convIdAtSend,
              kind,
              outcome: completedSuccessfully ? "done" : aborted ? "aborted" : "error",
            });
            await refreshConversations();
          }
        }
      }
    },
    [
      activeConv?.model, addToast, refreshConversations, beginStream, setMessages, setPendingApprovals, t,
      activeConvIdRef, lastRequest, callbacksRef,
      setStreamContent, setStreamReasoning, setStreamWriting, setStreamSteps,
    ],
  );
  return { session, runStream };
}

/**
 * A new turn and a continuation share a stream runner. A continuation picks up
 * after the previous actions settle without adding another user message.
 */
export function useAiChatStream(args: Args) {
  const { activeConvId, addToast } = args;
  const { t, locale } = useI18n();
  const { session, runStream } = useStreamRunner(args);
  const {
    streaming, streamContent, streamReasoning, streamSteps, streamWriting,
    pendingApprovals, setPendingApprovals, approvalBusyById, decidedActionIds, unconfirmableIds,
    clearConversationStream, stopGeneration, decideApproval, refreshActiveMessages,
    generation, activeConvIdRef, abortControllerRef, failedRequest, lastRequest,
  } = session;

  const sendMessage = useCallback(
    async (args: SendArgs, onAccepted?: (messageId: string | null) => void, onUnsent?: (reason: string) => void) => {
      // Two calls in the same tick see the same streaming state. The ref reserves the stream synchronously.
      if (!activeConvId || streaming || abortControllerRef.current) return;
      // Pin conversation for this generation so switch-away cannot write into another chat.
      const convIdAtSend = activeConvId;
      const body = { conversationId: convIdAtSend, ...args };
      const serialized = JSON.stringify(body);
      const validated = chatRequestSchema.safeParse(body);
      if (!validated.success) {
        const issue = validated.error.issues[0];
        const categoryLimit = issue?.code === "too_big" && issue.origin === "array";
        addToast("error", categoryLimit
          ? (locale === "zh" ? "每类附件每条消息最多可发送 8 个。" : "Each message can include up to 8 attachments of each type.")
          : issue?.message || t("aiPage.requestFailed"));
        return;
      }
      if (new TextEncoder().encode(serialized).byteLength > CHAT_REQUEST_MAX_BODY_BYTES) {
        addToast("error", t("aiPage.attachmentTooLarge", { name: t("aiPage.attachmentHint"), limit: 32 }));
        return;
      }
      await runStream({
        kind: "chat",
        convIdAtSend,
        args,
        onAccepted,
        onUnsent,
        request: (signal) => apiRequest<Response>("/api/ai/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: serialized,
          signal,
          raw: true,
        }),
      });
    },
    [activeConvId, addToast, runStream, streaming, locale, t, abortControllerRef],
  );

  /**
   * Resume the assistant after the actions of its last turn settled (POST …/continue): it reads their real
   * outcome and finishes the answer. No user message is written. Returns false when a stream is already open.
   */
  const continueConversation = useCallback(async (): Promise<boolean> => {
    if (!activeConvId || streaming || abortControllerRef.current) return false;
    const convIdAtSend = activeConvId;
    await runStream({
      kind: "continue",
      convIdAtSend,
      request: (signal) => apiRequest<Response>(`/api/ai/conversations/${convIdAtSend}/continue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal,
        raw: true,
      }),
    });
    return true;
  }, [activeConvId, runStream, streaming, abortControllerRef]);

  const recheckApproval = useCallback(async (approval: ToolApprovalNeeded) => {
    if (!activeConvId || streaming || abortControllerRef.current) {
      addToast("info", t("aiPage.continue.busy"));
      return;
    }
    const version = generation.current;
    // Set aside to be checked again, not declined: the old card and the assistant's reply say which.
    const cause = approval.unconfirmable ? "unverifiable" : "expired";
    const outcome = await decideApproval(approval, "reject", { reason: t(`aiPage.approvalCard.recheckReason.${cause}`) });
    if (outcome?.kind !== "settled" || outcome.status !== "REJECTED" ||
        version !== generation.current || activeConvIdRef.current !== activeConvId) return;
    // The proposal is named by its action and command, both already in the authorized history. Other card
    // parameters (a config preview) can be private.
    const command = approval.actionType === "execute_command" && typeof approval.params.command === "string" ? approval.params.command : "";
    await sendMessage({
      content: t(`aiPage.approvalCard.recheckPrompt.${cause}`, {
        action: t(`aiPage.actionType.${approval.actionType}`),
        target: command.length > 300 ? `${command.slice(0, 300)}…` : command || (approval.server?.name ?? approval.actionName),
      }),
      requireManualApproval: true, imageUrls: [], imageBase64: [], fileAttachments: [],
    });
  }, [activeConvId, addToast, decideApproval, sendMessage, streaming, t, generation, activeConvIdRef, abortControllerRef]);

  const retryFailedMessage = useCallback((id: string) => {
    const failed = failedRequest.current;
    if (failed?.conversationId !== activeConvId || failed.errorMessageId !== id) return;
    if (failed.kind === "continue") return continueConversation().then(() => undefined);
    if (failed.args) return sendMessage(failed.args, failed.onAccepted);
  }, [activeConvId, continueConversation, sendMessage, failedRequest]);

  return {
    retryFailedMessage,
    streaming,
    streamContent,
    streamReasoning,
    streamSteps,
    streamWriting,
    pendingApprovals,
    setPendingApprovals,
    approvalBusyById,
    decidedActionIds,
    unconfirmableIds,
    sendMessage,
    continueConversation,
    lastRequest,
    clearConversationStream,
    stopGeneration,
    decideApproval,
    recheckApproval,
    refreshActiveMessages,
  };
}
