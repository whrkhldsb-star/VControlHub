import { api } from "@/lib/http/api-client";
import { randomId } from "@/lib/ui/random-id";
import type { ConversationPage, Message } from "../ai-types";
import type { IncompleteReply } from "./ai-stream-frames";

/**
 * The transcript after a stream failed: what the server kept (every step that completed before the failure),
 * then the text that streamed but the server does not have, then the error. The local transcript alone used to
 * be kept, so tool steps and replies the server had already saved vanished until the page was reloaded.
 */
export function mergeTranscriptAfterError(server: Message[], partial: Message | null, errorMessage: Message): Message[] {
  if (!partial) return [...server, errorMessage];
  const streamed = partial.content.trim();
  let lastUser = -1;
  for (let index = server.length - 1; index >= 0; index -= 1) {
    if (server[index]!.role === "user") { lastUser = index; break; }
  }
  // The server may hold the same text in several replies of the turn (one per tool round).
  const saved = server.slice(lastUser + 1).filter((message) => message.role === "assistant").map((message) => message.content.trim()).filter(Boolean);
  let rest = streamed;
  for (const content of saved) rest = rest.split(content).join("");
  const alreadySaved = streamed === "" || rest.trim() === "" || saved.some((content) => content.includes(streamed));
  return alreadySaved ? [...server, errorMessage] : [...server, partial, errorMessage];
}

export function partialStreamMessage(
  conversationId: string,
  model: string | null,
  failure: IncompleteReply | null,
): Message | null {
  if (!failure || (!failure.content && !failure.reasoning)) return null;
  return {
    id: `stream-partial-${randomId()}`,
    conversationId,
    role: "assistant",
    content: failure.content,
    reasoningContent: failure.reasoning || null,
    imageUrls: "[]",
    model,
    inputTokens: null,
    outputTokens: null,
    latencyMs: null,
    createdAt: new Date().toISOString(),
  };
}

/** A failed refresh leaves the local transcript as the source for the error bubble. */
export async function readSavedMessages(conversationId: string): Promise<Message[] | null> {
  try {
    const data = await api.get<ConversationPage>(`/api/ai/conversations/${conversationId}`);
    return Array.isArray(data.conversation?.messages) ? data.conversation.messages : null;
  } catch {
    return null;
  }
}
