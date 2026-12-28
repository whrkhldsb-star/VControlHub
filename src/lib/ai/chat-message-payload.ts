import type { getConversationById } from "./service";
import type { ChatAttachments } from "./schema";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { resolveToolCall, toolAddress } from "@/lib/operations/tool-groups";
import { isRecord } from "@/lib/type-guards";

export type HistoryMessage = {
  role: "user" | "assistant" | "system" | "tool";
  content:
    | string
    | Array<{
        type: "text" | "image_url";
        text?: string;
        image_url?: { url: string; detail?: string };
      }>;
  tool_call_id?: string;
  tool_calls?: AiToolCall[];
};

export type AiToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

/**
 * What the replayed history may weigh, in characters (about 25,000-100,000 tokens, depending on the language). A thread
 * had only a row-count window (500 rows), far beyond any model's context: after enough turns, or one large text
 * attachment (each is stored whole and resent every turn), the provider answered "context length exceeded" to every
 * later message, and the only way out was a new conversation.
 */
export const AI_HISTORY_CHAR_BUDGET = 100_000;
/** What an image in the history counts for, whatever its address (its bytes are not text). */
const IMAGE_CHAR_COST = 2_000;

function messageWeight(message: HistoryMessage): number {
  const content = typeof message.content === "string"
    ? message.content.length
    : message.content.reduce((sum, part) => sum + (part.type === "text" ? (part.text?.length ?? 0) : IMAGE_CHAR_COST), 0);
  const calls = message.tool_calls?.reduce((sum, call) => sum + call.function.name.length + call.function.arguments.length, 0) ?? 0;
  return content + calls;
}

/**
 * The oldest whole turns (a user message and what followed it, tool calls with their results) are left out until the rest
 * fits the budget; the newest turn always stays, and so does the system prompt.
 */
export function fitHistoryToBudget(messages: HistoryMessage[], budget = AI_HISTORY_CHAR_BUDGET): HistoryMessage[] {
  const system = messages.filter((message) => message.role === "system");
  let rest = messages.filter((message) => message.role !== "system");
  const weight = (list: HistoryMessage[]) => list.reduce((sum, message) => sum + messageWeight(message), 0);
  const systemWeight = weight(system);
  while (rest.length > 0 && systemWeight + weight(rest) > budget) {
    const nextTurn = rest.findIndex((message, index) => index > 0 && message.role === "user");
    if (nextTurn === -1) break; // one turn left: it is the one being asked
    rest = rest.slice(nextTurn);
  }
  return [...system, ...rest];
}

type AiChatBody = {
  content?: string;
  imageUrls?: string[];
  imageBase64?: Array<{ mimeType: string; data: string }>;
  fileAttachments?: Array<{ name: string; content: string }>;
};

type ConversationForAiChat = Awaited<ReturnType<typeof getConversationById>>;

function safeJsonArray<T = unknown>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function isChatImageUrl(url: unknown): url is string {
  if (typeof url !== "string" || url.length > 2048) return false;
  try { return /^https?:$/.test(new URL(url).protocol); } catch { return false; }
}

/** Both a grouped call and an older, single-purpose call resolve to one hosted action. */
export function decodeToolCall(call: AiToolCall) {
  try {
    const args: unknown = JSON.parse(call.function.arguments);
    return isRecord(args) ? resolveToolCall(call.function.name, args) : null;
  } catch {
    return null;
  }
}

/** Config bodies belong on the review card alone. Retain only display fields, even on a malformed proposal. */
export function publicToolArguments(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name !== "modify_config" && name !== "patch_config") return args;
  const marker = "[REDACTED_CONFIG_CONTENT]";
  const fields = Object.fromEntries(["serverId", "serverQuery", "configPath", "reason"]
    .filter((key) => typeof args[key] === "string").map((key) => [key, args[key]]));
  if (name === "patch_config") {
    const editCount = Array.isArray(args.edits) ? args.edits.length : typeof args.editCount === "number" ? args.editCount : undefined;
    return { ...fields, edits: marker, editCount };
  }
  const contentLength = typeof args.content === "string" && args.content !== marker
    ? args.content.length
    : typeof args.contentLength === "number" ? args.contentLength : undefined;
  return { ...fields, content: marker, contentLength, ...(args.allowTruncation === true && { allowTruncation: true }) };
}

/** Keep the provider's original function name and call id so tool results still pair on replay. */
export function sanitizeToolCallsForProvider(calls: readonly AiToolCall[]): AiToolCall[] {
  return calls.map((call) => {
    const name = call.function?.name;
    const grouped = name === toolAddress("modify_config")?.group;
    if (name !== "modify_config" && name !== "patch_config" && !grouped) return call;
    const operation = decodeToolCall(call);
    // Truncated JSON or an unknown action can still contain most of a proposed file.
    const operationName = operation?.name ?? name;
    const input = publicToolArguments(operationName, operation?.args ?? {});
    const sanitized = grouped
      ? operationName === "modify_config" || operationName === "patch_config"
        ? { action: toolAddress(operationName)?.action, input }
        : { redacted: true }
      : input;
    return { ...call, function: { ...call.function, arguments: JSON.stringify(sanitized) } };
  });
}

type StoredConversationMessage = ConversationForAiChat["messages"][number];

const REDACTED_TOOL_ARGUMENTS = JSON.stringify({ redacted: true });

/** A replayed tool result the transcript projection withheld (its content is only the redaction marker). */
export function isContentFreeRedaction(content: string): boolean {
  try {
    const parsed: unknown = JSON.parse(content);
    return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as Record<string, unknown>).redacted === true &&
      (parsed as Record<string, unknown>).data === null && Object.keys(parsed).length === 2);
  } catch {
    return false;
  }
}

const INTERRUPTED_MARKER_TEXTS: ReadonlySet<string> = new Set([
  t("apiAiChat.streamInterrupted", "zh"),
  t("apiAiChat.streamInterrupted", "en"),
]);

/**
 * The assistant message a stream leaves when it is aborted before it said anything (the user stopped it, switched
 * conversation or closed the page): fixed copy, no tool calls, no actions. It marks where a turn was cut; it is
 * not an answer, so a continuation resumes from the turn before it.
 */
export function isInterruptedMarkerMessage(message: {
  role: string;
  content: string;
  toolCalls?: string | null;
  hostedActions?: readonly unknown[] | null;
}): boolean {
  if (message.role !== "assistant" || !INTERRUPTED_MARKER_TEXTS.has(message.content)) return false;
  if ((message.hostedActions?.length ?? 0) > 0) return false;
  const calls = message.toolCalls?.trim();
  return !calls || calls === "[]";
}

/** The action a stored reply answers: its own id, when that is the id of an action on this page. */
function storedActionIdOf(reply: StoredConversationMessage, actionIds: ReadonlySet<string>): string | null {
  return reply.id && actionIds.has(reply.id) ? reply.id : null;
}

export function buildAiChatMessagePayload(input: {
  body: AiChatBody;
  conv: ConversationForAiChat;
  isVisionCapable: boolean;
  locale: Locale;
  continuation?: boolean;
}): {
  allImageUrls: string[];
  historyMessages: HistoryMessage[];
  /** The stored messages behind the replayed history (after the budget cut): their sources are what it discloses. */
  replayedMessages: StoredConversationMessage[];
  userText: string;
  persistedText: string;
  attachments?: ChatAttachments;
} {
  const { body, conv, isVisionCapable, locale } = input;
  const historyMessages: HistoryMessage[] = [];
  const sources = new Map<HistoryMessage, StoredConversationMessage>();
  const replay = (entry: HistoryMessage, source: StoredConversationMessage) => {
    historyMessages.push(entry);
    sources.set(entry, source);
  };
  const replayedOf = (fitted: HistoryMessage[]) => fitted.flatMap((entry) => {
    const source = sources.get(entry);
    return source ? [source] : [];
  });
  const actionIds = new Set<string>();
  for (const message of conv.messages) for (const action of message.hostedActions ?? []) actionIds.add(action.id);

  if (conv.systemPrompt) {
    historyMessages.push({ role: "system", content: conv.systemPrompt });
  }

  // The history is the latest window of a long thread, cut by row count: it
  // can begin with tool results whose assistant call fell outside it.
  // Providers reject a result with no matching call, so those are dropped.
  // The window can open mid-thread on an assistant turn; Anthropic rejects a
  // history that does not start with the user, so the history starts at the
  // first user turn (results of calls left out are then dropped below).
  let reachedUserTurn = false;
  for (const [index, msg] of conv.messages.entries()) {
    if (msg.role === "system") continue;
    if (!reachedUserTurn) {
      if (msg.role !== "user") continue;
      reachedUserTurn = true;
    }

    if (msg.role === "tool") continue;
    if (msg.role === "assistant") {
      const calls = safeJsonArray<AiToolCall>(msg.toolCalls);
      // A reply pairs with a call of THIS assistant message: one bound to another message's action (a provider
      // call id is not unique across the conversation) is never replayed under this call.
      const ownActions = new Set((msg.hostedActions ?? []).map((action) => action.id));
      const replies = new Map<string, StoredConversationMessage>();
      for (let j = index + 1; calls.length && conv.messages[j]?.role === "tool"; j++) {
        const reply = conv.messages[j]!;
        if (!reply.toolCallId) continue;
        const bound = storedActionIdOf(reply, actionIds);
        if (bound && !ownActions.has(bound)) continue;
        replies.set(reply.toolCallId, reply);
      }
      const answered = calls.filter((call) => replies.has(call.id));
      if (answered.length) {
        // A withheld reply also withholds its call's arguments: the call id stays for pairing.
        const projected = answered.map((call) => isContentFreeRedaction(replies.get(call.id)!.content)
          ? { ...call, function: { ...call.function, arguments: REDACTED_TOOL_ARGUMENTS } }
          : call);
        replay({ role: "assistant", content: msg.content || "", tool_calls: sanitizeToolCallsForProvider(projected) }, msg);
        for (const call of answered) {
          const reply = replies.get(call.id)!;
          replay({ role: "tool", content: reply.content, tool_call_id: call.id }, reply);
        }
        continue;
      }
    }
    if (msg.role === "assistant" && !msg.content) continue;

    if (msg.role === "user" && isVisionCapable) {
      const imageUrls = safeJsonArray<string>(msg.imageUrls).filter(isChatImageUrl);
      if (imageUrls.length > 0) {
        replay({
          role: "user",
          content: [
            { type: "text", text: msg.content },
            ...imageUrls.map((url) => ({ type: "image_url" as const, image_url: { url } })),
          ],
        }, msg);
        continue;
      }
    }

    replay({ role: msg.role as "user" | "assistant", content: msg.content }, msg);
  }

  if (input.continuation) {
    const fitted = fitHistoryToBudget(historyMessages);
    return {
      allImageUrls: [],
      historyMessages: fitted,
      replayedMessages: replayedOf(fitted),
      userText: "",
      persistedText: "",
    };
  }

  const userText = (body.content ?? "").trim();
  const imageUrls = (body.imageUrls ?? []).filter(isChatImageUrl);
  const imageBase64 = body.imageBase64 ?? [];
  const files = body.fileAttachments ?? [];
  const hasImages = isVisionCapable && (imageUrls.length > 0 || imageBase64.length > 0);

  let fullText = userText;
  const ranges = files.map((file, index) => {
    fullText += (index ? "\n\n" : t("apiAiChat.attachmentPrefix", locale)) + `--- File: ${file.name} ---\n`;
    const start = fullText.length;
    fullText += file.content;
    const end = fullText.length;
    fullText += `\n--- End of ${file.name} ---`;
    return { name: file.name, start, end };
  });
  const attachments: ChatAttachments | undefined = files.length || imageBase64.length
    ? { version: 1, textLength: userText.length, ranges, localFiles: imageBase64.length }
    : undefined;

  if (hasImages) {
    historyMessages.push({
      role: "user",
      content: [
        { type: "text", text: fullText },
        ...imageUrls.map((url) => ({ type: "image_url" as const, image_url: { url } })),
        ...imageBase64.map((image) => ({
          type: "image_url" as const,
          image_url: { url: `data:${image.mimeType};base64,${image.data}` },
        })),
      ],
    });
  } else {
    historyMessages.push({ role: "user", content: fullText });
  }

  // Base64 data is provider-only and must never be persisted in chat history.
  // Text attachments are: `persistedText` is what the model saw this turn, so
  // the next turn (rebuilt from the database) can still refer to the file.
  const fitted = fitHistoryToBudget(historyMessages);
  return { allImageUrls: [...imageUrls], historyMessages: fitted, replayedMessages: replayedOf(fitted), userText, persistedText: fullText, attachments };
}
