/** What a conversation is stored under until something names it. Older ones carry the second title. */
export const UNTITLED_CONVERSATION_TITLES = ["New conversation", "新对话"];

/** Neither a question nor a person has named this conversation: the page shows a title in the reader's language. */
export function isUntitledConversation(title: string): boolean {
  return UNTITLED_CONVERSATION_TITLES.includes(title);
}
