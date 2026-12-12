"use client";

/**
 * `exportConversationToMarkdown` — fetches the full transcript for a
 * conversation and triggers a browser download of a Markdown file.
 *
 * Extracted from ai-client.tsx as a free function. The caller
 * still owns the active provider name + i18n closure.
 */
import { api } from "@/lib/http/api-client";
import type { ConversationPage, Message } from "./ai-types";

export async function exportConversationToMarkdown({
  conversationId,
  providerName,
  t,
}: {
  conversationId: string;
  providerName: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
}): Promise<void> {
  try {
    const data = await api.get<ConversationPage>(`/api/ai/conversations/${conversationId}`);
    const conv = data.conversation;
    if (!conv) {
      throw new Error(t("aiPage.exportNotFound"));
    }
    const pages: Message[][] = [conv.messages];
    let page = data;
    while (page.hasMore) {
      const first = page.conversation.messages[0];
      if (!first) throw new Error(t("aiPage.exportFailed"));
      const cursor = new URLSearchParams({ before: first.createdAt, beforeId: first.id });
      page = await api.get<ConversationPage>(`/api/ai/conversations/${conversationId}?${cursor}`);
      pages.push(page.conversation.messages);
    }
    const exportText = [
      `# ${conv.title}`,
      t("aiPage.modelMeta", { model: conv.model, provider: providerName || t("aiPage.modelUnknown") }),
      t("aiPage.createdMeta", { date: conv.createdAt }),
      "",
      ...pages.reverse().flat().map((m: Message) => {
        const role =
          m.role === "user"
            ? t("aiPage.roleUser")
            : m.role === "assistant"
              ? t("aiPage.roleAssistant")
              : m.role === "tool" ? t("search.category.tool") : t("aiPage.roleSystem");
        return `---\n${role}:\n\n${m.content}\n`;
      }),
    ].join("\n");
    const blob = new Blob([exportText], {
      type: "text/markdown;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${conv.title.replace(/[^a-zA-Z0-9\u4e00-\u9fff]/g, "_")}.md`;
    a.click();
    URL.revokeObjectURL(url);
  } catch (error) {
    if (error instanceof Error) throw error;
    throw new Error(t("aiPage.exportFailed"));
  }
}
