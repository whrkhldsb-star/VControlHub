import { AppError, ConflictError, NotFoundError } from "@/lib/errors";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { insertKnowledgeContext, prepareChatContext } from "./chat-context";
import { assertDependenciesVisible, currentHostedSession } from "./chat-disclosure";
import { finishChatGeneration } from "./chat-generation";
import { buildAiChatMessagePayload, isInterruptedMarkerMessage } from "./chat-message-payload";
import { createStreamingResponse, removeOrphanUserMessage } from "./chat-stream-response";
import { chatLogger, type ChatStreamInput, type ConversationForChat, type HostedStreamIdentity } from "./chat-turn";
import {
  emptyDisclosureDependencies,
  hasDisclosureDependencies,
  mergeDisclosureDependencies,
  type DisclosureActionRow,
} from "./hosted-disclosure";
import { missingHostedPermission } from "./hosted-helpers";
import { projectCommandOutcomeToHostedAction } from "./hosted-outcome";
import { getOpenAIToolsFormat } from "./hosted-tools";
import { buildKnowledgeContextForPrompt } from "./knowledge";
import { AiProviderHttpError } from "./provider-errors";
import type { ChatRequestBody } from "./schema";
import { claimContinuationGeneration, createMessage, getConversationById, sendChatRequest } from "./service";
import { detectModelCapabilities } from "./service-runtime";

export { buildModeSystemPrompt, insertKnowledgeContext } from "./chat-context";

/**
 * What the page is told when the provider refused the request: a localized sentence for the kind of refusal, and
 * the provider's own reason when it gave one (sanitized and bounded in provider-errors.ts). The reason used to be
 * dropped, so "request rejected (400)" was all there was to go on for an unknown model or an oversized request.
 */
export function providerHttpErrorMessage(error: AiProviderHttpError, locale: Locale): string {
  // A fixable refusal (unknown model, oversized conversation, rejected key) says what to do; any other one its kind.
  const message = t(`apiAiChat.providerError.${error.requestReason ?? error.failureKind}`, locale, { status: error.status });
  return error.detail ? t("apiAiChat.providerError.withDetail", locale, { message, detail: error.detail }) : message;
}

function chatRequestError(error: unknown, locale: Locale) {
  if (error instanceof AppError) return error;
  if (error instanceof AiProviderHttpError) {
    return new AppError({
      code: error.status === 429 ? "RATE_LIMITED" : "EXTERNAL_SERVICE_ERROR",
      status: error.status === 429 ? 429 : 502,
      message: providerHttpErrorMessage(error, locale),
      details: { providerStatus: error.status, category: error.failureKind },
    });
  }
  return new AppError({
    code: "EXTERNAL_SERVICE_ERROR",
    message: t("apiAiChat.requestFailedFallback", locale),
    status: 502,
  });
}

/** The latest assistant turn a continuation resumes from: markers of an aborted stream after it do not count. */
function latestContinuableAssistant(messages: ConversationForChat["messages"]) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "tool" || isInterruptedMarkerMessage(message)) continue;
    return message.role === "assistant" ? message : null;
  }
  return null;
}

async function startChatStream(
  input: HostedStreamIdentity & { signal?: AbortSignal; locale: Locale },
  conversation: ConversationForChat,
  context: Awaited<ReturnType<typeof prepareChatContext>>,
  historyActions: ReadonlyMap<string, DisclosureActionRow>,
  generation: Pick<ChatStreamInput, "userMessageId" | "leaseToken" | "firstQuestion" | "continuation">,
) {
  const { effectiveMode, historyDependencies, messages, pinnedServerIds, policies, inlineWaitSeconds, knowledgeBudget } = context;
  input.signal?.throwIfAborted();
  // Grants may have changed since the history was projected: protected inputs never reach the provider unless
  // the viewer may still see every one of them.
  if (hasDisclosureDependencies(historyDependencies)) {
    await assertDependenciesVisible(await currentHostedSession({ ...input, locale: input.locale }), historyDependencies, input.locale, undefined, historyActions);
  }
  const chat = await sendChatRequest(
    {
      providerId: conversation.provider.id,
      model: conversation.model,
      messages,
      temperature: conversation.temperature,
      max_tokens: conversation.maxTokens,
      top_p: conversation.topP,
      frequency_penalty: conversation.frequencyPenalty,
      presence_penalty: conversation.presencePenalty,
      stream: true,
      // Only tools this account may use are offered: a viewer without
      // server:ssh was otherwise sent read tools, called them, and got "no permission".
      tools: conversation.hostingEnabled
        ? getOpenAIToolsFormat(effectiveMode, (tool) => !missingHostedPermission(input.session, tool.actionType))
        : undefined,
    },
    input.session.userId,
    ...(input.signal ? [input.signal] : []),
  );
  return createStreamingResponse({
    signal: input.signal,
    upstream: chat.response,
    ...generation,
    knowledgeBudget,
    providerType: chat.providerType,
    startTime: chat.startTime,
    conversationId: conversation.id,
    model: conversation.model,
    hostingEnabled: conversation.hostingEnabled,
    automationMode: effectiveMode,
    requestedMode: conversation.automationMode,
    pinnedServerIds,
    policies,
    inlineWaitSeconds,
    session: input.session,
    reloadSession: input.reloadSession,
    locale: input.locale,
    providerId: conversation.provider.id,
    historyDependencies,
    historyActions,
    messages,
    temperature: conversation.temperature,
    maxTokens: conversation.maxTokens,
    topP: conversation.topP,
    frequencyPenalty: conversation.frequencyPenalty,
    presencePenalty: conversation.presencePenalty,
  });
}

export async function createAiChatResponse(input: HostedStreamIdentity & {
  body: ChatRequestBody & { conversationId: string; content: string };
  locale: Locale;
  signal?: AbortSignal;
}): Promise<Response> {
  input.signal?.throwIfAborted();
  let conversation: ConversationForChat;
  const historyActions = new Map<string, DisclosureActionRow>();
  try {
    conversation = await getConversationById(
      input.body.conversationId,
      input.session,
      undefined, historyActions,
    );
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
    throw new NotFoundError(t("apiAiChat.conversationNotFound", input.locale));
  }

  // Checking an expired proposal can ask for a fresh one, even in a conversation now set to run automatically.
  if (input.body.requireManualApproval && (conversation.automationMode === "AUTO" || conversation.automationMode === "FULL_AUTO")) {
    conversation = { ...conversation, automationMode: "ASSISTED" };
  }
  const payload = buildAiChatMessagePayload({
    body: input.body,
    conv: conversation,
    // As the composer decides what it accepts: the model's own vision support,
    // or the conversation's explicit switch (for models detection misses).
    // Only the switch counted here, so images the page accepted and sent were
    // silently dropped on a vision model with the switch off.
    isVisionCapable: conversation.enableVision || detectModelCapabilities(conversation.model).vision,
    locale: input.locale,
  });
  const turn = await prepareChatContext(conversation, payload, input.session);
  // Resolve fallible policy inputs before reserving the conversation. A failed
  // lookup must not leave an active user turn without a stream to release it.
  const userMessage = await createMessage({
    conversationId: conversation.id,
    role: "user",
    expectedUpdatedAt: conversation.updatedAt,
    content: payload.persistedText,
    attachmentMetadata: payload.attachmentMetadata,
    imageUrls: payload.allImageUrls,
  });
  try {
    const { context, hits } = await buildKnowledgeContextForPrompt({
      query: payload.userText,
      budget: turn.knowledgeBudget,
      session: input.session,
      // Nobody asked for these excerpts: only a clear match is put in front of the question.
      automatic: true,
    });
    if (context && Array.isArray(hits) && hits.length && hits.every(hit => typeof hit?.knowledgeBaseId === "string" && hit.knowledgeBaseId.trim())) {
      insertKnowledgeContext(turn.messages, context);
      turn.historyDependencies = mergeDisclosureDependencies(turn.historyDependencies, {
        ...emptyDisclosureDependencies(),
        knowledgeBases: (hits ?? []).map((hit) => hit.knowledgeBaseId),
      });
    }
  } catch (error) {
    chatLogger.warn(
      "Knowledge retrieval failed; continuing without context",
      error,
      {
        conversationId: conversation.id,
      },
    );
  }

  try {
    return await startChatStream(input, conversation, turn, historyActions, {
      firstQuestion: conversation.messages.length === 0 ? payload.userText : undefined,
      userMessageId: userMessage.id,
      leaseToken: typeof userMessage.toolCallId === "string" ? userMessage.toolCallId : undefined,
    });
  } catch (error) {
    await removeOrphanUserMessage(userMessage.id, conversation.id, userMessage.toolCallId ?? undefined);
    throw chatRequestError(error, input.locale);
  }
}

/**
 * Resume the assistant SSE loop after inline hosted actions settle, without
 * inserting a synthetic user message. Rejects with 409 Conflict if any tool
 * call in the latest assistant turn still lacks a final settled result.
 */
export async function createAiContinueResponse(input: HostedStreamIdentity & {
  conversationId: string;
  locale: Locale;
  signal?: AbortSignal;
}): Promise<Response> {
  input.signal?.throwIfAborted();
  let conversation: ConversationForChat;
  try {
    conversation = await getConversationById(input.conversationId, input.session);
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
    throw new NotFoundError(t("apiAiChat.conversationNotFound", input.locale));
  }

  // Self-heal any linked CommandRequests that finished before continue was called. A stream the user left (a
  // conversation switch, a closed tab) appends an "interrupted" marker after the turn it cut: the turn before the
  // marker is still the one to resume, and used to answer 409 for good.
  const latestAssistant = latestContinuableAssistant(conversation.messages);
  if (!latestAssistant || latestAssistant.hostedActions.length === 0) {
    throw new ConflictError(t("backend.ai.actionIsNotPendingConfirmation"));
  }
  const targetAssistantId = latestAssistant.id;
  for (const action of latestAssistant.hostedActions) {
    if (action.commandRequestId && ["PENDING_APPROVAL", "APPROVED", "EXECUTING"].includes(action.status)) {
      await projectCommandOutcomeToHostedAction(action.commandRequestId);
    }
  }
  const historyActions = new Map<string, DisclosureActionRow>();
  conversation = await getConversationById(input.conversationId, input.session, undefined, historyActions);
  const refreshedAssistant = latestContinuableAssistant(conversation.messages);
  // A REJECTED card is terminal: its reply is written with the rejection. Rows rejected before the rejection
  // recorded its completion time are tolerated here (the claim below still requires their reply).
  const unsettled = refreshedAssistant?.hostedActions.some((action) =>
    ["PENDING_APPROVAL", "APPROVED", "EXECUTING"].includes(action.status) || (!action.completedAt && action.status !== "REJECTED"),
  );
  if (
    !refreshedAssistant ||
    refreshedAssistant.id !== targetAssistantId ||
    refreshedAssistant.hostedActions.length === 0 ||
    unsettled
  ) {
    throw new ConflictError(t("backend.concurrency.lockBusy"));
  }

  // The markers after the resumed turn are not part of what the model said: they are not replayed (a history
  // that ends on an assistant message is read as a prefill, or refused).
  const resumedIndex = conversation.messages.findIndex((message) => message.id === targetAssistantId);
  conversation = {
    ...conversation,
    messages: conversation.messages.filter((message, index) => index <= resumedIndex || !isInterruptedMarkerMessage(message)),
  };
  const payload = buildAiChatMessagePayload({
    body: {},
    conv: conversation,
    isVisionCapable: conversation.enableVision || detectModelCapabilities(conversation.model).vision,
    locale: input.locale,
    continuation: true,
  });

  const turn = await prepareChatContext(conversation, payload, input.session);

  const userMessage = await claimContinuationGeneration({
    conversationId: conversation.id,
    expectedUpdatedAt: conversation.updatedAt,
    expectedAssistantMessageId: targetAssistantId,
  });
  try {
    return await startChatStream(input, conversation, turn, historyActions, {
      continuation: true,
      userMessageId: userMessage.id,
      leaseToken: userMessage.leaseToken,
    });
  } catch (error) {
    await finishChatGeneration(conversation.id, userMessage.id, undefined, userMessage.leaseToken).catch(() => undefined);
    throw chatRequestError(error, input.locale);
  }
}
