import { firstSearchParams } from "@/lib/http/first-search-param";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { requirePagePermission } from "@/lib/auth/page-guard";
import { getLinkedConversation, listPinnableServers } from "@/lib/ai/page-service";
import { DEFAULT_FULL_AUTO_TTL_MINUTES } from "@/lib/ai/execution-mode-limits";
import { resolveEffectivePolicyForOrigin } from "@/lib/command/approval-policy";
import { getApprovalPolicySettings } from "@/lib/command/approval-policy-settings";
import { getAiMaxFullAutoTtlMinutes } from "@/lib/settings/service";
import {
  listProviders,
  listChatProviders,
  listConversations,
  serializeConversationListItem,
  serializeProvider,
} from "@/lib/ai/service";
import type { AiCapabilities } from "./ai-automation-mode";
import { AiClient } from "./ai-client";

export const dynamic = "force-dynamic";

export default async function AiPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string | string[]; server?: string | string[]; c?: string | string[] }>;
}) {
  // Match chat APIs: require ai:chat at the page boundary (not bare session).
  const session = await requirePagePermission("ai:chat", { redirectTo: "/ai" });
  const canManageProviders = sessionHasPermission(session, "ai:manage");
  const canReadServers = sessionHasPermission(session, "server:read");
  const params = firstSearchParams(await searchParams);
  const requestedServer = params.server?.trim().slice(0, 64) || null;
  const requestedConvId = params.c?.trim().slice(0, 64) || null;
  const [providers, conversations, policies, maxFullAutoTtlMinutes, servers] = await Promise.all([
    canManageProviders
      ? listProviders(session.userId).then((rows) => rows.map((p) => ({
          ...serializeProvider(p), settings: JSON.stringify(p.settings ?? {}), defaultModel: p.defaultModel ?? "",
        })))
      : listChatProviders(session.userId),
    listConversations(session),
    getApprovalPolicySettings(),
    // Only new Full auto grants need this setting. Chat and existing grants remain available.
    getAiMaxFullAutoTtlMinutes().catch(() => null),
    listPinnableServers(session, requestedServer),
  ]);
  const allConversations = [...conversations];
  if (requestedConvId && !allConversations.some((conv) => conv.id === requestedConvId)) {
    const linked = await getLinkedConversation(session, requestedConvId);
    if (linked) allConversations.unshift(linked);
  }
  // "Ask AI" deep links (server cards, alert pages…) prefill the composer via
  // ?q=. Bounded like any user-supplied string rendered back into the page.
  const draft = params.q?.slice(0, 2000) ?? "";
  // ?server=<id> (aiServerHref) starts a conversation pinned to that server — when this account may reach it.
  const initialPinnedServerId = requestedServer && servers.some((server) => server.id === requestedServer) ? requestedServer : null;

  const capabilities: AiCapabilities = {
    canAuto: sessionHasPermission(session, "ai:action:auto"),
    canFullAuto: sessionHasPermission(session, "ai:action:full-auto"),
    canExecute: sessionHasPermission(session, "command:execute"),
    canApprove: sessionHasPermission(session, "command:approve"),
    canReadServers,
    canUseServerTools: sessionHasPermission(session, "server:ssh"),
    aiMaxAutomationMode: policies.aiMaxAutomationMode,
    selfReviewPolicy: policies.commandSelfReview,
    isPlatformAdmin: sessionHasPermission(session, "team:manage"),
    aiCommandPolicy: resolveEffectivePolicyForOrigin(policies, "AI_CHAT"),
    fullAutoAllowCritical: policies.aiFullAutoAllowCritical,
    maxFullAutoTtlMinutes,
    defaultFullAutoTtlMinutes: Math.min(DEFAULT_FULL_AUTO_TTL_MINUTES, maxFullAutoTtlMinutes ?? DEFAULT_FULL_AUTO_TTL_MINUTES),
  };

  return (
    <AiClient
      canManageProviders={canManageProviders}
      initialProviders={providers}
      initialConversations={allConversations.map(serializeConversationListItem)}
      initialDraft={draft}
      capabilities={capabilities}
      servers={servers}
      initialPinnedServerId={initialPinnedServerId}
      pinnedServerRejected={Boolean(requestedServer) && !initialPinnedServerId}
    />
  );
}
