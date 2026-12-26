"use client";

/**
 * Chat transcript renderer for the AI page.
 *
 * Owns the scrollable message viewport: history messages, streaming
 * preview bubble, "thinking…" placeholder, drag-drop wiring, and the
 * tray of actions that wait for a decision under it.
 *
 * Pure presentation — the parent
 * still drives streaming/approval state.
 *
 * Approval cards are AiToolApprovalCard (risk and reasons, inline edit,
 * critical acknowledgement); an action the page follows shows its live run or
 * review receipt under its transcript entry; the streaming timeline shows what
 * each call returned; and a settled turn offers to continue the answer.
 *
 * Scrolling: the transcript is its own viewport (`min-h-0` in the chat column) and only that viewport is moved.
 * It follows new content while the reader is at the bottom, stays put while they read further up (a "jump to latest"
 * button appears), and goes to the end when a conversation opens or the user sends a message. It used to call
 * scrollIntoView on a bottom marker, which also scrolled the page and pulled the composer and the shell upward.
 */
import { type DragEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n/use-locale";
import { maySelfReview } from "@/lib/command/inline-approval";
import type { Message, ModelCapabilities, StreamStep, ToolApprovalNeeded } from "./ai-types";
import { type AiCapabilities, DEFAULT_AI_CAPABILITIES } from "./ai-automation-mode";
import { formatAllowedTypes } from "./ai-file-helpers";
import { distanceFromBottom, JUMP_BUTTON_PX, scrollContainerToBottom, STICK_TO_BOTTOM_PX } from "./ai-scroll";
import { isStreamErrorMessage } from "./ai-stream-error";
import { ArrowDown } from "@/components/icons";
import { IconChevronDown } from "@/components/nav-icons";
import { Notice } from "@/components/ui-primitives";
import { CountBadge } from "@/components/page-shell";
import { cn } from "@/lib/ui/cn";
import type { AiCopyLabels } from "./ai-copy-button";
import { AiContinueBanner } from "./ai-continue-banner";
import { AiToolApprovalCard } from "./ai-tool-approval-card";
import { AiApprovalSheet, useApprovalSheet } from "./ai-approval-sheet";
import type { ApprovalDecisionOptions } from "./hooks/use-ai-chat-stream";
import type { ContinuationView } from "./hooks/use-ai-continuation";
import type { RollbackState, TrackedAction } from "./hooks/use-hosted-action-tracker";
import { AiMessageActions, AiToolFailures, toolFailuresByMessage } from "./ai-message-actions";
import { AiMessageBody, AiStreamingReply } from "./ai-message-content";
import type { UnsentQuestion } from "./hooks/use-unsent-question";
import { ActionButton } from "@/components/action-button";

const EMPTY_ACTIONS = {};

type Props = {
  messages: Message[];
  unsent?: UnsentQuestion | null;
  streaming: boolean;
  streamContent: string;
  streamReasoning: string;
  /** The answer's tool calls so far, shown under its text. */
  streamSteps?: StreamStep[];
  /** The tools of a round are done and the model is writing its answer. */
  streamWriting?: boolean;
  pendingApprovals: ToolApprovalNeeded[];
  approvalBusyById: Record<string, boolean>;
  onApproval: (
    approval: ToolApprovalNeeded,
    action: "confirm" | "reject" | "recheck",
    options?: ApprovalDecisionOptions,
  ) => void;
  currentModelCaps: ModelCapabilities;
  /** The open conversation: when it changes the transcript starts again at its end. */
  conversationKey?: string | null;
  onDrop: (event: DragEvent<HTMLDivElement>) => void;
  onDragOver: (event: DragEvent<HTMLDivElement>) => void;
  /** Re-send the latest accepted turn. An error bubble retries its own request. */
  onRegenerate?: () => void;
  onRetry?: (messageId: string) => void;
  /** Why the conversation's history could not be loaded; shown instead of "nothing said yet". */
  loadError?: string | null;
  onRetryLoad?: () => void;
  /** What the account may do: predicts whether a confirmation runs now or goes to review. */
  capabilities?: AiCapabilities;
  /** Actions the page follows (running, waiting for review, just settled), by action id. */
  trackedActions?: Record<string, TrackedAction>;
  onCancelAction?: (actionId: string) => void;
  /** Propose restoring the backup of a completed config change (a new card; never runs by itself). */
  onRollbackAction?: (actionId: string, options?: { force?: boolean }) => void;
  rollbackById?: Record<string, RollbackState>;
  /** Continue the answer after its actions settled. */
  continuation?: ContinuationView;
  /** `/ai?c=…&action=<id>`: the card to bring into view. */
  highlightActionId?: string | null;
};

function useMessageHistory({
  messages, streaming, unsent, onRegenerate, onRetry, capabilities = DEFAULT_AI_CAPABILITIES,
  trackedActions = EMPTY_ACTIONS, onCancelAction, onRollbackAction, rollbackById = EMPTY_ACTIONS,
}: Props) {
  const { t } = useI18n();
  // Cancelling needs command:execute (a submitter without it may only withdraw a request still under review).
  const canCancel = capabilities.canExecute;
  const canReviewOwn = capabilities.canApprove && maySelfReview(capabilities);
  const cancel = useCallback((actionId: string) => onCancelAction?.(actionId), [onCancelAction]);
  // Tool-role rows are never rendered; filter once per messages change —
  // re-running this on every stream chunk was pure waste, and the index math
  // below needs the filtered array anyway.
  const visibleMsgs = useMemo(
    () => messages.filter((msg) => msg.role !== "tool"),
    [messages],
  );
  const failuresByMessage = useMemo(() => toolFailuresByMessage(messages), [messages]);
  const lastIdx = visibleMsgs.length - 1;
  const copyLabels = useMemo<AiCopyLabels>(() => ({
    label: t("aiPage.copyCode"),
    copiedLabel: t("aiPage.copyOrCopied"),
    failedLabel: t("aiPage.copyFailed"),
  }), [t]);

  const hasUnsent = Boolean(unsent);
  // A token in the streaming tail changes none of the historical rows. Card, access and locale updates still do.
  const historyRows = useMemo(() => visibleMsgs.map((msg, idx) => {
    const hostedActions = msg.hostedActions ?? [];
    const toolFailures = failuresByMessage.get(msg.id);
    const isErrorBubble = isStreamErrorMessage(msg);
    return (
      <div
        key={msg.id}
        className={`flex gap-3 ${msg.role === "user" ? "justify-end" : ""}`}
      >
        {msg.role !== "user" && (
          <div className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-xl border border-[var(--accent-border)] bg-[var(--accent-bg)]">
            <svg
              className="h-4 w-4 text-[var(--accent)]"
              fill="none"
              stroke="currentColor"
              width="24" height="24" viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M9.75 3.104v5.714a2.25 2.25 0 01-.659 1.591L5 14.5M9.75 3.104c-.251.023-.501.09-.75.202-.25.112-.499.268-.75.468M9.75 3.104c.251.023.501.09.75.202.25.112.499.268.75.468M5 14.5l-1.43 1.43a2.25 2.25 0 01-3.182 0l-.03-.03a2.25 2.25 0 010-3.182L5 14.5zm0 0l6.25-6.25"
              />
            </svg>
          </div>
        )}
        <div
          data-error-reply={isErrorBubble ? "" : undefined}
          className={`max-w-[88%] sm:max-w-[80%] rounded-2xl border px-3 py-2 text-sm leading-relaxed sm:px-4 sm:py-2.5 ${
            isErrorBubble
              ? "border-[var(--danger-border)] bg-[var(--danger-bg)] text-[var(--danger)]"
              : msg.role === "user"
                ? "border-[var(--accent-border)] bg-[var(--accent-bg)] text-[var(--text-primary)]"
                : "border-[var(--border-subtle)] bg-[var(--surface-elevated)] text-[var(--text-secondary)]"
          }`}
        >
          <AiMessageBody
            msg={msg}
            isLast={idx === lastIdx && !hasUnsent}
            isErrorBubble={isErrorBubble}
            streaming={streaming}
            copyLabels={copyLabels}
            onRegenerate={onRegenerate}
            onRetry={onRetry}
            hasToolFailures={Boolean(toolFailures)}
          >
            {msg.stoppedHere && !msg.withheld && (
              <p className="mt-2 text-xs font-medium text-[var(--warning)]">{t("aiPage.stoppedIncomplete")}</p>
            )}
            {toolFailures ? <AiToolFailures failures={toolFailures} /> : null}
            {hostedActions.length > 0 && (
              <AiMessageActions
                hostedActions={hostedActions}
                trackedActions={trackedActions}
                canReviewOwn={canReviewOwn}
                canCancel={canCancel}
                cancel={cancel}
                onRollbackAction={onRollbackAction}
                rollbackById={rollbackById}
              />
            )}
          </AiMessageBody>
        </div>
        {msg.role === "user" && (
          <div className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)] text-xs font-semibold text-[var(--accent)]">
            U
          </div>
        )}
      </div>
    );
  }), [visibleMsgs, failuresByMessage, lastIdx, hasUnsent, streaming, onRegenerate, onRetry, copyLabels, trackedActions, canReviewOwn, canCancel, cancel, onRollbackAction, rollbackById, t]);
  return { historyRows, visibleMsgs, copyLabels, canReviewOwn, canCancel, cancel };
}

function useTranscriptScroll(visibleMsgs: Message[], {
  conversationKey = null, messages, streamContent, streamReasoning, streamSteps, streamWriting, continuation,
}: Props) {
  /* ── The transcript's own viewport: follow the end while the reader is there ── */
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  // At (or near) the bottom: new content keeps it there. Reading further up: it stays put.
  const stickRef = useRef(true);
  // The latest message the user sent: a new one brings the reader to the end.
  const latestUserMessageId = useMemo(() => {
    for (let index = visibleMsgs.length - 1; index >= 0; index -= 1) {
      if (visibleMsgs[index]!.role === "user") return visibleMsgs[index]!.id;
    }
    return null;
  }, [visibleMsgs]);
  // Where the reader scrolled up, if they did: the button belongs to that conversation and that last message, so
  // opening another conversation or sending a message (both go to the end) takes it away without another render.
  const [scrolledUp, setScrolledUp] = useState<{ conversation: string | null; message: string | null } | null>(null);
  const showJump = scrolledUp !== null && scrolledUp.conversation === conversationKey && scrolledUp.message === latestUserMessageId;
  const followIfStuck = useCallback(() => {
    if (stickRef.current) scrollContainerToBottom(scrollRef.current);
  }, []);
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = distanceFromBottom(el);
    stickRef.current = distance <= STICK_TO_BOTTOM_PX;
    // Scroll events come in bursts: the state changes (and the list renders again) only when the button should
    // appear or go, never on every event.
    setScrolledUp((current) => {
      if (distance <= JUMP_BUTTON_PX) return null;
      if (current && current.conversation === conversationKey && current.message === latestUserMessageId) return current;
      return { conversation: conversationKey, message: latestUserMessageId };
    });
  }, [conversationKey, latestUserMessageId]);
  const jumpToLatest = useCallback(() => {
    stickRef.current = true;
    setScrolledUp(null);
    scrollContainerToBottom(scrollRef.current, true);
  }, []);
  // Another conversation opens at its end; a message the user just sent is shown with the answer that follows,
  // wherever they were reading.
  useLayoutEffect(() => {
    stickRef.current = true;
    scrollContainerToBottom(scrollRef.current);
  }, [conversationKey, latestUserMessageId]);
  // New or longer content: followed while stuck to the bottom.
  useLayoutEffect(followIfStuck, [followIfStuck, messages, streamContent, streamReasoning, streamSteps, streamWriting, continuation?.state]);
  // Content that grows by itself (an image that loads, a details block that opens, a code block that renders).
  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => followIfStuck());
    observer.observe(content);
    return () => observer.disconnect();
  }, [followIfStuck]);

  return { scrollRef, contentRef, showJump, onScroll, jumpToLatest };
}

export function AiMessageList(props: Props) {
  const {
    messages, unsent, streaming, streamContent, streamReasoning, streamSteps = [], streamWriting = false,
    pendingApprovals, approvalBusyById, onApproval, currentModelCaps, onDrop, onDragOver, loadError,
    onRetryLoad, capabilities = DEFAULT_AI_CAPABILITIES, trackedActions = EMPTY_ACTIONS,
    continuation, highlightActionId = null,
  } = props;
  const { t } = useI18n();
  const { historyRows, visibleMsgs, copyLabels, canReviewOwn, canCancel, cancel } = useMessageHistory(props);
  const { scrollRef, contentRef, showJump, onScroll, jumpToLatest } = useTranscriptScroll(visibleMsgs, props);

  const sheet = useApprovalSheet();
  const [folded, setFolded] = useState<string[]>([]);
  const trayCollapsed = pendingApprovals.every((approval) => folded.includes(approval.actionId));
  const collapse = () => setFolded(pendingApprovals.map((item) => item.actionId));
  const renderCard = (approval: ToolApprovalNeeded) => (
    <AiToolApprovalCard
      key={approval.actionId}
      approval={approval}
      sheet={sheet}
      busy={Boolean(approvalBusyById[approval.actionId])}
      capabilities={capabilities}
      highlighted={approval.actionId === highlightActionId}
      onDecide={onApproval}
    />
  );

  return (
    <div data-ai-transcript="" className="flex min-h-0 flex-1 flex-col">
    <div className="relative flex min-h-0 flex-1 flex-col">
    <div
      ref={scrollRef}
      data-ai-scroll=""
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3 sm:px-4 sm:py-4"
      onScroll={onScroll}
      onDrop={onDrop}
      onDragOver={onDragOver}
    >
    {/* An empty conversation centres its placeholder in the viewport; otherwise the turns stack from the top. */}
    <div ref={contentRef} className={messages.length === 0 && !streaming && !loadError && !unsent ? "h-full" : "space-y-4"}>
      {loadError && messages.length === 0 && !streaming ? (
        <Notice tone="danger" action={onRetryLoad ? { label: t("common.retry"), onClick: onRetryLoad } : undefined}>
          {loadError}
        </Notice>
      ) : null}
      {messages.length === 0 && !streaming && !loadError && !unsent && (
        <div className="flex flex-col items-center justify-center h-full text-[var(--text-muted)]">
          <svg
            className="w-12 h-12 mb-3 opacity-30"
            fill="none"
            stroke="currentColor"
            width="24" height="24" viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1}
              d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
            />
          </svg>
          <p className="text-sm">{t("aiPage.placeholder")}</p>
          <p className="text-xs mt-1 text-[var(--text-muted)]">
            {t("aiPage.dragPasteHint", { types: formatAllowedTypes(currentModelCaps, t) })}
          </p>
        </div>
      )}
      {historyRows}
      {unsent && !streaming && <UnsentReply value={unsent} />}

      {streaming && (
        <AiStreamingReply
          streamContent={streamContent}
          streamReasoning={streamReasoning}
          streamSteps={streamSteps}
          streamWriting={streamWriting}
          copyLabels={copyLabels}
          trackedActions={trackedActions}
          canReviewOwn={canReviewOwn}
          canCancel={canCancel}
          cancel={cancel}
        />
      )}
      {continuation && !streaming && !unsent ? <AiContinueBanner view={continuation} /> : null}
    </div>
    </div>
    {showJump ? (
      <button
        type="button"
        data-ai-jump-latest=""
        onClick={jumpToLatest}
        aria-label={t("aiPage.jumpToLatest")}
        className="absolute bottom-3 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] shadow-[var(--shadow-md)] transition hover:text-[var(--accent)]"
      >
        <ArrowDown size={13} aria-hidden />
        {t("aiPage.jumpToLatest")}
      </button>
    ) : null}
    </div>
    {pendingApprovals.length > 0 && (
      <section
        data-pending-approvals=""
        aria-label={t("aiPage.pendingApprovalsTitle")}
        className="flex max-h-[45%] min-h-0 shrink-0 flex-col border-t border-[var(--warning-border)] bg-[color-mix(in_srgb,var(--warning-bg)_96%,var(--surface))] shadow-[0_-8px_20px_rgba(0,0,0,0.16)]"
      >
        <button
          type="button"
          aria-expanded={!trayCollapsed}
          onClick={trayCollapsed ? () => setFolded([]) : collapse}
          className="flex w-full shrink-0 items-center gap-2 px-3 py-1.5 text-left text-xs font-medium text-[var(--warning)] sm:px-4"
        >
          <span>{t("aiPage.pendingApprovalsTitle")}</span>
          <CountBadge>{pendingApprovals.length}</CountBadge>
          <span className="ml-auto text-[11px] font-normal text-[var(--text-muted)]">
            {t(trayCollapsed ? "aiPage.pendingApprovals.expand" : "aiPage.pendingApprovals.collapse")}
          </span>
          <IconChevronDown size={14} aria-hidden className={cn("shrink-0 transition-transform", !trayCollapsed && "rotate-180")} />
        </button>
        {trayCollapsed ? null : sheet ? (
          <AiApprovalSheet approvals={pendingApprovals} highlighted={highlightActionId} renderCard={renderCard} onClose={collapse} />
        ) : (
          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain px-2 pb-2 sm:px-4">
            {pendingApprovals.map(renderCard)}
          </div>
        )}
      </section>
    )}
    </div>
  );
}

function UnsentReply({ value }: { value: UnsentQuestion }) {
  const { t } = useI18n();
  const draft = value.draft.trim();
  const excerpt = draft.length > 32 ? draft.slice(0, 32) + "…" : draft;
  return (
    <div data-error-reply="" className="ml-auto max-w-[90%] space-y-2 break-words">
      <Notice tone="danger" title={t("aiPage.unsent")} onDismiss={value.dismiss} dismissLabel={t("common.close")}>
        <p className="whitespace-pre-wrap text-[var(--text-primary)]">{value.question}</p>
        <p className="mt-1">{value.error}</p>
        {value.needsAttachments ? <p>{t("aiPage.reselectLocalAttachments")}</p> : draft && (
          <ActionButton className="mt-2 max-w-full" size="sm" variant="secondary" onClick={value.retry}>
            <span className="truncate">{t("aiPage.retryQuestion", { question: excerpt })}</span>
          </ActionButton>
        )}
      </Notice>
    </div>
  );
}
