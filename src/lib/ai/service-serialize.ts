/** AI service — the DTOs of providers and conversations the routes send (their queries are in `./service-crud`). */
import { isChatImageUrl } from "./chat-message-payload";
import { chatAttachmentsSchema } from "./schema";
import type { createProvider, getConversationById, listConversations } from "./service-crud";

/* ── Serialization ──────────────────────────────────────────── */

export function serializeProvider(p: Awaited<ReturnType<typeof createProvider>>) {
  return {
    ...p,
    apiKey: p.apiKey ? "••••••••" : "",
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

function storedImages(raw: string) {
  try {
    const urls: unknown = JSON.parse(raw);
    const safe = Array.isArray(urls) ? urls.filter(isChatImageUrl) : [];
    return { imageUrls: JSON.stringify(safe), removed: Array.isArray(urls) && urls.length !== safe.length };
  } catch {
    return { imageUrls: "[]", removed: false };
  }
}

export function serializeConversation(c: Awaited<ReturnType<typeof getConversationById>>) {
  // The stored pins scope execution; a response discloses only those the viewer may still read.
  const { disclosedPinnedServerIds, ...conversation } = c;
  return {
    ...conversation,
    automationModeExpiresAt: c.automationModeExpiresAt?.toISOString() ?? null,
    pinnedServerIds: disclosedPinnedServerIds ?? [],
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
    messages: c.messages.map((m) => {
      const { replayActionType: _type, generationLease: _lease, generationExpiresAt: _expiry, disclosure: _sources, ...message } = m;
      const { imageUrls, removed } = storedImages(m.imageUrls);
      const attachments = m.role === "user" && m.attachments != null ? chatAttachmentsSchema.safeParse(m.attachments) : null;
      return {
        ...message,
        imageUrls,
        attachments: attachments?.data ?? null,
        ...(m.role === "user" && (removed || attachments?.success === false) && { requiresLocalFiles: true }),
        createdAt: m.createdAt.toISOString(),
        hostedActions: m.hostedActions.map((action) => ({
          ...action,
          createdAt: action.createdAt.toISOString(),
          approvedAt: action.approvedAt?.toISOString() ?? null,
          executedAt: action.executedAt?.toISOString() ?? null,
          completedAt: action.completedAt?.toISOString() ?? null,
        })),
      };
    }),
  };
}

export function serializeConversationListItem(
  c: Awaited<ReturnType<typeof listConversations>>[number]
) {
  return {
    ...c,
    automationModeExpiresAt: c.automationModeExpiresAt?.toISOString() ?? null,
    pinnedServerIds: c.pinnedServerIds ?? [],
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}
