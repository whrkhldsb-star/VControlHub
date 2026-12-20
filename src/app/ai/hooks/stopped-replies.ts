import { api } from "@/lib/http/api-client";
import type { ConversationPage, Message } from "../ai-types";

/** A fresh read decides whether a local fragment can still be shown, including after a later turn. */
export function withStoppedReplies(saved: Message[], previous: Message[]): Message[] {
  const stopped = new Map(previous.filter((message) => message.stoppedHere).map((message) => [message.id, message]));
  if (!stopped.size) return saved;
  return saved.map((message) => {
    const preview = stopped.get(message.id);
    if (!preview || !message.interrupted || message.withheld || message.conversationId !== preview.conversationId) return message;
    return { ...message, stoppedHere: true, content: preview.content, reasoningContent: preview.reasoningContent };
  });
}

/** The first GET can beat the transaction writing the interruption marker after an HTTP disconnect. */
export async function readAfterStop(conversationId: string, interruptionId: string | null, current: () => boolean) {
  let messages: Message[] | undefined;
  for (const delay of [0, 150, 400, 900, 1800]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    if (!current()) return;
    const data = await api.get<ConversationPage>(`/api/ai/conversations/${conversationId}`);
    messages = data.conversation?.messages;
    if (!interruptionId || !messages || messages.some((message) => message.id === interruptionId)) break;
  }
  return messages;
}
