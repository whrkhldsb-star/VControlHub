import Image from "next/image";
import { memo, type ReactNode } from "react";
import { useI18n } from "@/lib/i18n/use-locale";
import { renderMessageMarkdown } from "./ai-markdown-renderer";
import type { Message, StreamStep } from "./ai-types";
import { AlertTriangle, ArrowDown, ArrowUp, Loader2 } from "@/components/icons";
import { AiCopyButton, type AiCopyLabels } from "./ai-copy-button";
import { AiStreamSteps } from "./ai-stream-steps";
import { useLabel } from "./ai-tool-approval-card";
import type { TrackedAction } from "./hooks/use-hosted-action-tracker";

const EMPTY_TOOL_CONTENT = new Set([
  "(无响应内容)",
  "(no response content)",
  "(无响应)",
  "(no response)",
]);

const MessageMarkdown = memo(renderMessageMarkdown);

type MessageBodyProps = {
  msg: Message;
  isLast: boolean;
  isErrorBubble: boolean;
  streaming: boolean;
  copyLabels: AiCopyLabels;
  onRegenerate?: () => void;
  onRetry?: (messageId: string) => void;
  /** Some of its calls failed before they had a card: lines under it say so. */
  hasToolFailures?: boolean;
  children: ReactNode;
};

export function AiMessageBody({
  msg, isLast, isErrorBubble, streaming, copyLabels, onRegenerate, onRetry, hasToolFailures = false, children,
}: MessageBodyProps) {
  const { t } = useI18n();
  const label = useLabel();
  let imageUrls: string[];
  try {
    imageUrls = JSON.parse(msg.imageUrls || "[]");
  } catch {
    imageUrls = [];
  }
  const hostedActions = msg.hostedActions ?? [];
  const hasToolOnlyContent =
    (hostedActions.length > 0 || hasToolFailures) &&
    (!msg.content.trim() || EMPTY_TOOL_CONTENT.has(msg.content.trim()));
  // A reply the server withheld from this viewer: a notice says so and why. It has no text to copy.
  const withheld = msg.withheld === true;
  const showRegenerate = Boolean(onRegenerate) && isLast && msg.role === "assistant" && !streaming && !isErrorBubble;
  const showRetry = Boolean(onRetry) && isLast && isErrorBubble && !streaming;
  return (
    <>
      {msg.reasoningContent && (
        <details className="mb-2">
          <summary className="text-xs text-[var(--text-muted)] cursor-pointer hover:text-[var(--text-muted)]">
            {t("aiPage.thinkingProcess")}
          </summary>
          <div className="mt-1 p-2 bg-[var(--input-bg)] rounded-lg text-xs text-[var(--text-muted)] whitespace-pre-wrap">
            {msg.reasoningContent}
          </div>
        </details>
      )}
      {withheld ? (
        <div data-withheld-reply={msg.withheldReason ?? "access_changed"} className="flex items-start gap-2 text-[var(--text-muted)]">
          <AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0 text-[var(--warning)]" />
          <div className="min-w-0 break-words">
            <p className="font-medium text-[var(--text-secondary)]">{t("aiPage.withheld.title")}</p>
            <p className="mt-0.5 text-xs">{label(`aiPage.withheld.${msg.withheldReason ?? "access_changed"}`, t("aiPage.withheld.access_changed"))}</p>
          </div>
        </div>
      ) : !hasToolOnlyContent && (isErrorBubble ? (
        // The colours say "failed" only to those who see them: the icon says it too.
        <div className="flex items-start gap-2">
          <AlertTriangle size={14} aria-hidden className="mt-1 shrink-0" />
          <div className="min-w-0 break-words"><MessageMarkdown content={msg.content} {...copyLabels} /></div>
        </div>
      ) : (
        <div className="break-words"><MessageMarkdown content={msg.content} {...copyLabels} /></div>
      ))}
      {children}
      {Array.isArray(imageUrls) && imageUrls.length > 0 && (
        <div className="flex flex-wrap gap-2 mt-2">
          {imageUrls.map((url, i) => (
            <Image
              key={i}
              src={url}
              alt={t("aiPage.attachment", { index: i + 1 })}
              width={200}
              height={200}
              unoptimized
              className="max-w-[200px] max-h-[200px] rounded-lg object-cover border border-[var(--border)]"
              onError={(e) => {
                (e.currentTarget as HTMLImageElement).style.display =
                  "none";
              }}
            />
          ))}
        </div>
      )}
      {msg.role === "assistant" &&
        (msg.inputTokens || msg.outputTokens || msg.latencyMs) && (
          <div className="mt-2 flex gap-3 text-xs text-[var(--text-muted)]">
            {msg.model && <span>{msg.model}</span>}
            {/* Sent and received tokens: the arrows were characters, and nothing said what they counted. */}
            {msg.inputTokens != null && (
              <span className="inline-flex items-center gap-0.5" title={t("aiPage.tokens.input")}>
                <ArrowUp size={12} aria-hidden />
                <span className="sr-only">{t("aiPage.tokens.input")}</span>
                {msg.inputTokens}
              </span>
            )}
            {msg.outputTokens != null && (
              <span className="inline-flex items-center gap-0.5" title={t("aiPage.tokens.output")}>
                <ArrowDown size={12} aria-hidden />
                <span className="sr-only">{t("aiPage.tokens.output")}</span>
                {msg.outputTokens}
              </span>
            )}
            {msg.latencyMs != null && (
              <span>{(msg.latencyMs / 1000).toFixed(1)}s</span>
            )}
          </div>
        )}
      {!hasToolOnlyContent && !withheld && (
        <div className="mt-1.5 flex items-center gap-3">
          {/* A phone gets taller targets here; a desktop keeps its dense line. */}
          <AiCopyButton text={msg.content} ariaLabel={t("aiPage.copyAria")} {...copyLabels} label={t("aiPage.copy")} className="max-sm:min-h-8" />
          {(showRegenerate || showRetry) && (
            <button
              type="button"
              onClick={showRetry ? () => onRetry?.(msg.id) : onRegenerate}
              className="flex items-center gap-1 text-xs text-[var(--text-muted)] transition hover:text-[var(--accent)] max-sm:min-h-8"
            >
              <svg className="h-3 w-3" fill="none" stroke="currentColor" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
              {showRetry ? t("aiPage.retry") : t("aiPage.regenerate")}
            </button>
          )}
        </div>
      )}
    </>
  );
}

type StreamingReplyProps = {
  streamContent: string;
  streamReasoning: string;
  streamSteps: StreamStep[];
  streamWriting: boolean;
  copyLabels: AiCopyLabels;
  trackedActions: Record<string, TrackedAction>;
  canReviewOwn: boolean;
  canCancel: boolean;
  cancel: (actionId: string) => void;
};

export function AiStreamingReply({
  streamContent, streamReasoning, streamSteps, streamWriting, copyLabels,
  trackedActions, canReviewOwn, canCancel, cancel,
}: StreamingReplyProps) {
  const { t } = useI18n();
  // Reasoning can stream before any answer text: it is shown on its own.
  if (!streamContent && !streamReasoning && streamSteps.length === 0) {
    return (
      <div className="flex gap-3">
        <div className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-xl border border-[var(--accent-border)] bg-[var(--accent-bg)]">
          <div className="flex gap-0.5">
            <span className="h-1 w-1 animate-bounce rounded-full bg-[var(--accent)] [animation-delay:0ms]" />
            <span className="h-1 w-1 animate-bounce rounded-full bg-[var(--accent)] [animation-delay:150ms]" />
            <span className="h-1 w-1 animate-bounce rounded-full bg-[var(--accent)] [animation-delay:300ms]" />
          </div>
        </div>
        <div data-tile className="px-4 py-2.5 text-sm text-[var(--text-muted)]">
          {t("aiPage.thinkingDetail")}
        </div>
      </div>
    );
  }
  return (
    <div className="flex gap-3">
      <div className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-xl border border-[var(--accent-border)] bg-[var(--accent-bg)]">
        <svg
          className="h-4 w-4 animate-pulse text-[var(--accent)]"
          fill="none"
          stroke="currentColor"
          width="24" height="24" viewBox="0 0 24 24"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M9.75 3.104v5.714a2.25 2.25 0 01-.659 1.591L5 14.5"
          />
        </svg>
      </div>
      <div data-tile className="max-w-[88%] px-3 py-2 text-sm leading-relaxed text-[var(--text-secondary)] sm:max-w-[80%] sm:px-4 sm:py-2.5">
        {streamReasoning && (
          <details open className="mb-2">
            <summary className="text-xs text-[var(--color-action-text)]/60 cursor-pointer">
              {t("aiPage.thinking")}
            </summary>
            <div className="mt-1 p-2 bg-[var(--input-bg)] rounded-lg text-xs text-[var(--text-muted)] whitespace-pre-wrap">
              {streamReasoning}
            </div>
          </details>
        )}
        {streamContent ? <div className="break-words"><MessageMarkdown content={streamContent} {...copyLabels} /></div> : null}
        {streamSteps.length > 0 ? (
          <AiStreamSteps
            steps={streamSteps}
            canReviewOwn={canReviewOwn}
            separated={Boolean(streamContent)}
            trackedActions={trackedActions}
            canCancel={canCancel}
            onCancelAction={cancel}
          />
        ) : null}
        {streamWriting ? (
          <p data-stream-writing="" role="status" className="mt-2 flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
            <Loader2 size={12} aria-hidden className="animate-spin" />
            {t("aiPage.step.writingAnswer")}
          </p>
        ) : null}
      </div>
    </div>
  );
}
