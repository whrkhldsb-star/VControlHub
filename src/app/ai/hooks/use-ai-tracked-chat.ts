import { useCallback, useEffect, useMemo, useRef } from "react";

import type { ToastFn } from "@/components/toast-provider";
import { useI18n } from "@/lib/i18n/use-locale";
import { useResultsShownOnPage } from "@/lib/ui/results-on-page";
import {
  mergePendingApprovals,
  pendingApprovalsFromMessages,
  settledActionIds,
} from "../ai-hosted-action-utils";
import { type ToolExecutionEvent, useAiChatStream } from "./use-ai-chat-stream";
import type { UseConversationsResult } from "./use-conversations";
import { useHostedActionTracker } from "./use-hosted-action-tracker";

export function useAiTrackedChat(
  { activeConv, activeConvId, messages, setMessages, refreshConversations }: UseConversationsResult,
  addToast: ToastFn,
) {
  const { t } = useI18n();
  // The tracker reports a settled action; the transcript is then read again, except while a stream is open
  // (it reads the transcript itself when it ends, and a read during it would double the answer on screen).
  const streamingRef = useRef(false);
  const refreshAfterSettleRef = useRef<() => void>(() => undefined);
  const refreshIfIdle = useCallback(() => {
    if (!streamingRef.current) refreshAfterSettleRef.current();
  }, []);
  const tracker = useHostedActionTracker({
    activeConvId,
    messages,
    addToast,
    onSettled: refreshIfIdle,
    onRollbackRequested: refreshIfIdle,
  });
  const { track } = tracker;
  const onToolExecution = useCallback((event: ToolExecutionEvent) => {
    track({
      actionId: event.actionId,
      conversationId: event.conversationId,
      mode: event.phase === "awaiting_review" ? "review" : "run",
      commandRequestId: event.commandRequestId,
      // The server stopped waiting for this command but it still runs: the page continues the answer when it ends.
      autoContinue: event.phase === "timeout",
    });
  }, [track]);

  const stream = useAiChatStream({
    activeConv,
    activeConvId,
    setMessages,
    refreshConversations,
    addToast,
    onToolExecution,
  });
  const { streaming, refreshActiveMessages, pendingApprovals: streamedPendingApprovals, decidedActionIds, unconfirmableIds } = stream;
  useEffect(() => {
    streamingRef.current = streaming;
    refreshAfterSettleRef.current = () => {
      void refreshActiveMessages().catch(() => addToast("error", t("aiPage.historyLoadFailed")));
    };
  }, [streaming, refreshActiveMessages, addToast, t]);

  const pendingApprovals = useMemo(() => {
    const settled = settledActionIds(messages);
    return mergePendingApprovals(
      // A card that arrived in the stream is dropped once the transcript shows its action settled.
      streamedPendingApprovals.filter((approval) => !settled.has(approval.actionId)),
      pendingApprovalsFromMessages(messages),
      // A decision the server accepted: its card goes at once, not when the transcript is read again.
    ).filter((approval) => !decidedActionIds.has(approval.actionId))
      .map((approval) => (unconfirmableIds.has(approval.actionId) ? { ...approval, unconfirmable: true } : approval));
  }, [messages, streamedPendingApprovals, decidedActionIds, unconfirmableIds]);

  // The open conversation prints the result of every command it ran on that command's card: no toast for it here.
  const ranHere = useMemo(() => [
    ...messages.filter((message) => !activeConvId || !message.conversationId || message.conversationId === activeConvId)
      .flatMap((message) => (message.hostedActions ?? []).map((action) => action.commandRequestId)),
    ...Object.values(tracker.tracked).map((action) => action.commandRequestId),
  ].filter((id): id is string => Boolean(id)), [messages, activeConvId, tracker.tracked]);
  useResultsShownOnPage(ranHere);

  return { stream, tracker, pendingApprovals };
}
