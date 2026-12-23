import { t, type Locale } from "@/lib/i18n/service-translations";
import { HostedStreamAccessError, type StreamDisclosure } from "./chat-disclosure";
import { followUpFailureText, streamReadErrorText } from "./chat-failure-text";
import { withChatGeneration } from "./chat-generation";
import { sanitizeToolCallsForProvider, type AiToolCall } from "./chat-message-payload";
import { consumeProviderChatStream, type ChatStreamState } from "./chat-stream";
import { processHostedTools } from "./chat-tool-execution";
import {
  chatLogger,
  MAX_PERSISTED_ASSISTANT_CHARS,
  STREAM_TOTAL_TIMEOUT_MS,
  type ChatStreamInput,
  type HostedToolInput,
  type ToolResult,
} from "./chat-turn";
import { MAX_INLINE_TURN_WAIT_BUDGET_MS, maxToolRoundsForMode } from "./execution-mode";
import { IDENTICAL_READ_ROUNDS, isAutomaticMode } from "./execution-mode-limits";
import { missingHostedPermission } from "./hosted-helpers";
import { getOpenAIToolsFormat } from "./hosted-tools";
import { sendChatRequest } from "./service";

const MAX_ANSWER_TOOL_CALLS = 32;
const TOOL_FOLLOW_UP_IDLE_TIMEOUT_MS = 60_000;

/** `failure`: why the model did not answer with them itself. It used to be in the log alone. */
function toolResultFallback(results: ToolResult[], failure: string | null, locale: Locale): string {
  const summaries = results.map((item) => {
    const execution =
      item.result && typeof item.result === "object"
        ? (item.result as Record<string, unknown>)
        : undefined;
    const data =
      execution?.data && typeof execution.data === "object"
        ? (execution.data as Record<string, unknown>)
        : undefined;
    const templates = Array.isArray(data?.templates) ? data.templates : [];
    const templateNames = templates.flatMap((template) => {
      if (!template || typeof template !== "object") return [];
      const name = (template as Record<string, unknown>).name;
      return typeof name === "string" && name.trim() ? [name.trim()] : [];
    });
    if (templateNames.length > 0) {
      return `${item.toolName}: ${templateNames.join(", ")}`;
    }
    const serialized =
      JSON.stringify(execution?.data ?? item.result) ?? String(item.result);
    return `${item.toolName}: ${serialized.length > 1200 ? `${serialized.slice(0, 1200)}...` : serialized}`;
  });
  const text = `${t("apiAiChat.toolResults", locale)}\n\n${summaries.map((summary) => `- ${summary}`).join("\n")}`;
  return failure ? `${t("apiAiChat.noAnswerAfterTools", locale, { reason: failure })}\n\n${text}` : text;
}

/** One budget spans the initial tool calls and every provider follow-up in this answer. */
export function createChatToolLoop(
  input: ChatStreamInput,
  disclosure: StreamDisclosure,
  output: Pick<HostedToolInput, "signal" | "send" | "sendComment">,
) {
  const { signal, send, sendComment } = output;
  const { disclosureScopes, turnSources, revalidateResults, replyDisclosure, releaseEvent } = disclosure;
  const mutatingStepsRef = { count: 0 };
  const turnWaitDeadlineMs = Date.now() + MAX_INLINE_TURN_WAIT_BUDGET_MS;
  const maxRounds = maxToolRoundsForMode(input.automationMode);
  let remainingCalls = MAX_ANSWER_TOOL_CALLS;

  function takeCalls(calls: AiToolCall[]) {
    const accepted = calls.slice(0, remainingCalls);
    remainingCalls -= accepted.length;
    return accepted;
  }

  async function run(result: ChatStreamState, assistantMessageId: string) {
    const readDigests = isAutomaticMode(input.automationMode) ? new WeakMap<ToolResult, string>() : undefined;
    const runTools = (toolCalls: AiToolCall[], messageId: string) => processHostedTools({
      readDigests, disclosureScopes, checkContext: revalidateResults,
      signal, userMessageId: input.userMessageId, leaseToken: input.leaseToken, knowledgeBudget: input.knowledgeBudget,
      toolCalls,
      conversationId: input.conversationId,
      assistantMessageId: messageId,
      session: input.session,
      reloadSession: input.reloadSession,
      locale: input.locale,
      automationMode: input.automationMode,
      requestedMode: input.requestedMode,
      pinnedServerIds: input.pinnedServerIds,
      policies: input.policies,
      inlineWaitSeconds: input.inlineWaitSeconds,
      turnWaitDeadlineMs,
      mutatingStepsRef,
      turnSources,
      send,
      sendComment,
    });
    const toolResults = input.hostingEnabled ? await runTools(result.toolCalls, assistantMessageId) : [];

    let finalInputTokens = result.inputTokens;
    let finalOutputTokens = result.outputTokens;
    // Tool rounds: the follow-up keeps the tool definitions so the
    // model can chain calls (list the servers, then check one) instead of
    // stopping after a single round with "next I would look at…". Bounded
    // by MAX_TOOL_ROUNDS; the last round carries no tools so it must answer
    // in text, and a call that needs approval ends the chain.
    const allToolResults = [...toolResults];
    const toolMessage = (toolResult: (typeof toolResults)[number]) => ({
      role: "tool" as const,
      content: JSON.stringify(toolResult.result),
      tool_call_id: toolResult.toolCallId,
    });
    let roundMessages = [
      ...input.messages,
      { role: "assistant" as const, content: result.content || "", tool_calls: sanitizeToolCallsForProvider(result.toolCalls) },
      ...toolResults.map(toolMessage),
    ];
    let pendingCalls = result.toolCalls;
    let pendingResults = toolResults;
    let rounds = 0;
    let previousReadRound: string | undefined;
    let identicalReadRounds = 0;
    while (
      pendingCalls.length > 0 &&
      pendingResults.length > 0 &&
      pendingResults.every((toolResult) => !toolResult.needsApproval)
    ) {
      rounds += 1;
      // Any mutation, failure or different batch breaks the streak. Reads are still executed and authorized
      // afresh each time: a changing result is progress, even when the model asks the same question.
      const digests = readDigests && pendingResults.map(item => readDigests.get(item));
      const readRound = digests?.length === pendingCalls.length && digests.every(Boolean) ? digests.join(":") : undefined;
      identicalReadRounds = readRound && readRound === previousReadRound ? identicalReadRounds + 1 : readRound ? 1 : 0;
      previousReadRound = readRound;
      const stalled = identicalReadRounds >= IDENTICAL_READ_ROUNDS;
      const lastRound = stalled || rounds >= maxRounds || remainingCalls === 0;
      let followUpPersisted = false;
      let interruptedFollowUp = false;
      let failure: string | null = null;
      let nextCalls: typeof result.toolCalls = [];
      let nextResults: typeof toolResults = [];
      signal.throwIfAborted();
      await withChatGeneration(input.conversationId, input.userMessageId, async () => undefined, input.leaseToken);
      await revalidateResults();
      signal.throwIfAborted();
      // The tools are done and the model is writing: the page says so instead of sitting on a finished step.
      send({ type: "progress", phase: "writing_answer", round: rounds });
      try {
        const followUp = await sendChatRequest(
          {
            providerId: input.providerId,
            model: input.model,
            messages: stalled ? [...roundMessages, { role: "system", content: "The same read-only checks returned unchanged results. Give your final answer using the available results." }] : roundMessages,
            temperature: input.temperature,
            max_tokens: input.maxTokens,
            top_p: input.topP,
            frequency_penalty: input.frequencyPenalty,
            presence_penalty: input.presencePenalty,
            stream: true,
            tools: lastRound || !input.hostingEnabled
              ? undefined
              : getOpenAIToolsFormat(input.automationMode, (tool) => !missingHostedPermission(input.session, tool.actionType)),
          },
          input.session.userId,
          signal,
        );
        if (followUp.response.body) {
          // Read the grants again before the first token of this round is released.
          await revalidateResults();
          const followUpResult = await consumeProviderChatStream({
            body: followUp.response.body,
            providerType: followUp.providerType,
            // This text can quote the tool: it streams under the periodic grant check and is withdrawn (and
            // never persisted) if the check before persisting refuses it.
            onEvent: releaseEvent(true),
            signal,
            idleTimeoutMs: TOOL_FOLLOW_UP_IDLE_TIMEOUT_MS,
            totalTimeoutMs: STREAM_TOTAL_TIMEOUT_MS,
          });
          signal.throwIfAborted();
          disclosure.assertNotRevoked();
          const calls = lastRound || followUpResult.readError ? [] : takeCalls(followUpResult.toolCalls);
          interruptedFollowUp = Boolean(followUpResult.readError);
          if (interruptedFollowUp || followUpResult.content || followUpResult.reasoning || calls.length > 0) {
            const rawContent = interruptedFollowUp
              ? [followUpResult.content, t("apiAiChat.streamInterrupted", input.locale)].filter(Boolean).join("\n\n")
              : followUpResult.content || (calls.length > 0 ? "" : t("apiAiChat.emptyContent", input.locale));
            const content = rawContent.length > MAX_PERSISTED_ASSISTANT_CHARS
              ? rawContent.slice(0, MAX_PERSISTED_ASSISTANT_CHARS)
              : rawContent;
            const reasoningContent = followUpResult.reasoning && followUpResult.reasoning.length > MAX_PERSISTED_ASSISTANT_CHARS
              ? followUpResult.reasoning.slice(0, MAX_PERSISTED_ASSISTANT_CHARS)
              : followUpResult.reasoning || undefined;
            const row = await withChatGeneration(input.conversationId, input.userMessageId, async (tx) => {
              await revalidateResults(tx);
              return tx.aiMessage.create({
                data: {
                  conversationId: input.conversationId,
                  role: "assistant",
                  content,
                  reasoningContent,
                  toolCalls: JSON.stringify(sanitizeToolCallsForProvider(calls)),
                  imageUrls: replyDisclosure(),
                  model: input.model,
                  inputTokens: followUpResult.inputTokens,
                  outputTokens: followUpResult.outputTokens,
                  latencyMs: Date.now() - followUp.startTime,
                },
              });
            }, input.leaseToken);
            await revalidateResults();
            disclosure.markPersisted();
            followUpPersisted = Boolean(followUpResult.content || followUpResult.reasoning);
            if (calls.length > 0) {
              nextCalls = calls;
              nextResults = await runTools(calls, row.id);
              allToolResults.push(...nextResults);
              roundMessages = [
                ...roundMessages,
                { role: "assistant" as const, content: followUpResult.content || "", tool_calls: sanitizeToolCallsForProvider(calls) },
                ...nextResults.map(toolMessage),
              ];
              // Another round (or an approval card) speaks for this one.
              followUpPersisted = true;
            }
          }
          if (interruptedFollowUp) {
            send({ type: "error", error: streamReadErrorText(followUpResult.readError, Boolean(followUpResult.content), input.locale) });
            return;
          }
          finalInputTokens =
            (finalInputTokens ?? 0) + (followUpResult.inputTokens ?? 0);
          finalOutputTokens =
            (finalOutputTokens ?? 0) + (followUpResult.outputTokens ?? 0);
        }
      } catch (error) {
        signal.throwIfAborted();
        if (interruptedFollowUp || error instanceof HostedStreamAccessError) throw error;
        failure = followUpFailureText(error, input.locale);
        chatLogger.warn(
          "AI tool follow-up failed; keeping completed tool result",
          error,
          {
            conversationId: input.conversationId,
            round: rounds,
          },
        );
      }
      if (!followUpPersisted) {
        const fallback = toolResultFallback(pendingResults, failure, input.locale);
        await withChatGeneration(input.conversationId, input.userMessageId, async (tx) => {
          await revalidateResults(tx);
          return tx.aiMessage.create({
            data: {
              conversationId: input.conversationId,
              role: "assistant",
              content: fallback,
              imageUrls: replyDisclosure(),
              model: input.model,
              latencyMs: Date.now() - input.startTime,
            },
          });
        }, input.leaseToken);
        await revalidateResults();
        send({ type: "content", content: fallback });
      }
      pendingCalls = nextCalls;
      pendingResults = nextResults;
    }

    if (allToolResults.length) await revalidateResults();
    return { inputTokens: finalInputTokens, outputTokens: finalOutputTokens, toolResults: allToolResults };
  }

  return { takeCalls, run };
}
