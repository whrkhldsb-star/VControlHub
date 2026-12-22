import { prisma } from "@/lib/db";
import { getErrorMessage } from "@/lib/http/error-message";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { createStreamDisclosure, HostedStreamAccessError } from "./chat-disclosure";
import { finishChatGeneration, withChatGeneration } from "./chat-generation";
import { sanitizeToolCallsForProvider } from "./chat-message-payload";
import { consumeProviderChatStream, ProviderStreamClosedError } from "./chat-stream";
import { createChatToolLoop } from "./chat-tool-loop";
import {
  chatLogger,
  MAX_PERSISTED_ASSISTANT_CHARS,
  SSE_HEARTBEAT_INTERVAL_MS,
  STREAM_TOTAL_TIMEOUT_MS,
  type ChatStreamInput,
} from "./chat-turn";

const encoder = new TextEncoder();
const PRIMARY_STREAM_IDLE_TIMEOUT_MS = 90_000;
/** How often the stream looks whether it has been silent for a heartbeat interval. */
const SSE_KEEPALIVE_TICK_MS = 2_500;

function encodeSse(payload: unknown): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
}

/**
 * What the person reads when the provider's answer could not be read to its end. A connection the provider closed
 * midway says so in their language, and that what arrived is above: Node's own word for it ("terminated") said nothing.
 */
export function streamReadErrorText(error: unknown, partial: boolean, locale: Locale): string {
  if (error instanceof ProviderStreamClosedError) return t(partial ? "apiAiChat.providerClosedMidway" : "apiAiChat.providerClosedBeforeAnswer", locale);
  return getErrorMessage(error, t("apiAiChat.streamErrorFallback", locale));
}

function isConversationDeletedDuringStream(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; message?: unknown; meta?: unknown };
  if (candidate.code !== "P2003") return false;
  const detail = `${typeof candidate.message === "string" ? candidate.message : ""} ${JSON.stringify(candidate.meta ?? {})}`;
  return /ai_messages_conversationId_fkey|conversationId/i.test(detail);
}

export function createStreamingResponse(input: ChatStreamInput): Response {
  // A continuation can reuse the same user message, so bind the local preview to this generation alone.
  const interruptionId = crypto.randomUUID();
  let cancelled = false;
  let consumerCancelled = false;
  let assistantPersisted = false;
  let finishedAnswer = false;
  const abortController = new AbortController();
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  const stopKeepalive = () => {
    if (keepaliveTimer) clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  };
  const onRequestAbort = () => {
    cancelled = true;
    abortController.abort(input.signal?.reason);
  };
  if (input.signal?.aborted) onRequestAbort();
  else input.signal?.addEventListener("abort", onRequestAbort, { once: true });
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let lastSentAt = Date.now();
      const send = (payload: unknown) => {
        if (cancelled) return;
        try {
          controller.enqueue(encodeSse(payload));
          lastSentAt = Date.now();
        } catch {
          cancelled = true;
          consumerCancelled = true;
          abortController.abort();
        }
      };
      const sendComment = (comment: string) => {
        if (cancelled) return;
        try {
          controller.enqueue(encoder.encode(`: ${comment}\n\n`));
          lastSentAt = Date.now();
        } catch {
          cancelled = true;
          consumerCancelled = true;
          abortController.abort();
        }
      };
      // The response is never silent for long, whatever it is waiting for (the provider's first token after a
      // tool round, a tool, a lock): reverse proxies drop a stream that says nothing for their idle timeout
      // (60 s by default), which cut long follow-up answers off with no error on either side.
      keepaliveTimer = setInterval(() => {
        if (!cancelled && Date.now() - lastSentAt >= SSE_HEARTBEAT_INTERVAL_MS) sendComment("keepalive");
      }, SSE_KEEPALIVE_TICK_MS);
      (keepaliveTimer as { unref?: () => void }).unref?.();
      const disclosure = createStreamDisclosure(input, abortController, send);
      const { protectedInputs, revalidateResults, releaseEvent, replyDisclosure } = disclosure;
      const tools = createChatToolLoop(input, disclosure, { signal: abortController.signal, send, sendComment });
      const cleanupOrphanUser = async () => {
        if (!input.continuation) {
          await removeOrphanUserMessage(input.userMessageId, input.conversationId, input.leaseToken);
        }
      };
      const close = () => {
        if (!consumerCancelled) {
          cancelled = true;
          controller.close();
        }
      };

      try {
        if (!input.upstream.body) {
          await cleanupOrphanUser();
          send({
            type: "error",
            error: t("apiAiChat.cannotReadStream", input.locale),
          });
          return;
        }

        // The provider has answered and is about to write from protected sources: the grants are read once more
        // before its first token is released (they were checked before the request was sent).
        if (protectedInputs) await revalidateResults();
        const result = await consumeProviderChatStream({
          body: input.upstream.body,
          providerType: input.providerType,
          onEvent: releaseEvent(protectedInputs),
          signal: abortController.signal,
          idleTimeoutMs: PRIMARY_STREAM_IDLE_TIMEOUT_MS,
          totalTimeoutMs: STREAM_TOTAL_TIMEOUT_MS,
        });
        disclosure.assertNotRevoked();
        if (cancelled) {
          const persisted = await persistInterruptedAssistant(input, interruptionId, replyDisclosure());
          if (!persisted) {
            await cleanupOrphanUser();
          }
          return;
        }
        const streamError = result.readError
          ? { type: "error", error: streamReadErrorText(result.readError, Boolean(result.content || result.reasoning), input.locale) }
          : null;
        if (streamError && !protectedInputs) send(streamError);

        result.toolCalls = tools.takeCalls(result.toolCalls);
        const clampedContent = result.content.length > MAX_PERSISTED_ASSISTANT_CHARS
          ? result.content.slice(0, MAX_PERSISTED_ASSISTANT_CHARS)
          : result.content;
        const clampedReasoning = result.reasoning && result.reasoning.length > MAX_PERSISTED_ASSISTANT_CHARS
          ? result.reasoning.slice(0, MAX_PERSISTED_ASSISTANT_CHARS)
          : result.reasoning;
        const assistant = await withChatGeneration(input.conversationId, input.userMessageId, async (tx) => {
          if (protectedInputs) await revalidateResults(tx);
          return tx.aiMessage.create({
            data: {
              conversationId: input.conversationId,
              role: "assistant",
              content:
                clampedContent ||
                (result.toolCalls.length > 0
                  ? ""
                  : t("apiAiChat.emptyContent", input.locale)),
              reasoningContent: clampedReasoning || undefined,
              toolCalls: JSON.stringify(result.readError ? [] : sanitizeToolCallsForProvider(result.toolCalls)),
              // The sources this reply was generated from, re-checked on every later read and replay.
              imageUrls: replyDisclosure(),
              model: input.model,
              inputTokens: result.inputTokens,
              outputTokens: result.outputTokens,
              latencyMs: Date.now() - input.startTime,
            },
          });
        }, input.leaseToken);
        assistantPersisted = true;
        if (protectedInputs) {
          await revalidateResults();
          // Persisted under a passing check: this text is no longer withdrawn by a later failure.
          disclosure.markPersisted();
          if (streamError) send(streamError);
        }
        // Partial text is useful history, but an interrupted tool request must
        // never execute or leave an unanswered tool call in the next prompt.
        if (result.readError || cancelled) return;
        const answer = await tools.run(result, assistant.id);
        if (!answer) return;
        finishedAnswer = true;
        send({
          type: "done",
          inputTokens: answer.inputTokens,
          outputTokens: answer.outputTokens,
          latencyMs: Date.now() - input.startTime,
          toolResults: answer.toolResults,
        });
      } catch (error) {
        if (cancelled) {
          const persisted = await persistInterruptedAssistant(input, interruptionId, replyDisclosure());
          if (!persisted) {
            await cleanupOrphanUser();
          }
          return;
        }
        if (isConversationDeletedDuringStream(error)) {
          chatLogger.info("AI conversation deleted before stream persistence completed", {
            conversationId: input.conversationId,
            userId: input.session.userId,
          });
          return;
        }
        chatLogger.error("Failed to finalize AI chat stream", error, {
          conversationId: input.conversationId,
          userId: input.session.userId,
        });
        if (!assistantPersisted) {
          await cleanupOrphanUser();
        }
        // Text already shown from sources the viewer may no longer read is withdrawn before the error is said.
        if (error instanceof HostedStreamAccessError && disclosure.releasedProtected) send({ type: "retract" });
        send({
          type: "error",
          error: getErrorMessage(
            error,
            t("apiAiChat.streamErrorFallback", input.locale),
          ),
        });
      } finally {
        stopKeepalive();
        input.signal?.removeEventListener("abort", onRequestAbort);
        try { await finishChatGeneration(input.conversationId, input.userMessageId, finishedAnswer ? input.firstQuestion : undefined, input.leaseToken); } finally { close(); }
      }
    },
    cancel() {
      cancelled = true;
      consumerCancelled = true;
      stopKeepalive();
      abortController.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-AI-User-Message-Id": input.userMessageId,
      "X-AI-Interruption-Id": interruptionId,
    },
  });
}

async function persistInterruptedAssistant(input: {
  conversationId: string;
  userMessageId: string;
  leaseToken?: string;
  model: string;
  locale: Locale;
}, id: string, disclosure: string) {
  try {
    await withChatGeneration(input.conversationId, input.userMessageId, (tx) => tx.aiMessage.create({
      data: {
        id,
        conversationId: input.conversationId,
        role: "assistant",
        content: t("apiAiChat.streamInterrupted", input.locale),
        // Only the marker is stored. Its grants also gate the same page's in-memory preview on refresh.
        imageUrls: disclosure,
        model: input.model,
      },
    }), input.leaseToken);
    return true;
  } catch (error) {
    chatLogger.error("Failed to persist interrupted AI message", error, {
      conversationId: input.conversationId,
    });
    return false;
  }
}

export async function removeOrphanUserMessage(
  messageId: string,
  conversationId: string,
  leaseToken?: string,
) {
  try {
    await prisma.aiMessage.deleteMany({
      where: { id: messageId, conversationId, role: "user", ...(leaseToken ? { toolCallId: leaseToken } : {}) },
    });
  } catch (error) {
    chatLogger.error("Failed to remove orphan AI user message", error, {
      conversationId,
      messageId,
    });
  }
}
