import { useCallback, useEffect, useRef } from "react";
import { useSearchParams } from "next/navigation";

import type { ToastFn } from "@/components/toast-provider";
import { replaceBrowserUrl } from "@/lib/browser-history";
import { useI18n } from "@/lib/i18n/use-locale";
import type { QuickStartChoice } from "../ai-empty-state";
import type { ConvItem } from "../ai-types";
import type { useAiSendActions } from "./use-ai-send-actions";
import type { AutomationModeController } from "./use-automation-mode";
import { useConversations } from "./use-conversations";

export function useAiNavigation({
  initialConversations,
  canManageProviders,
  setShowProviders,
}: {
  initialConversations: ConvItem[];
  canManageProviders: boolean;
  setShowProviders: (show: boolean) => void;
}) {
  const searchParams = useSearchParams();
  const panelParam = searchParams?.get("panel") ?? null;
  const convParam = searchParams?.get("c") ?? null;
  const highlightActionId = searchParams?.get("action") ?? null;
  const initialActiveConvId =
    convParam && initialConversations.some((c) => c.id === convParam) ? convParam : null;
  const workspace = useConversations({ initialConversations, initialActiveConvId });
  const { conversations, activeConvId, setActiveConvId } = workspace;

  const conversationsRef = useRef(conversations);
  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  // Track the ?c= value written by this component so Next adopting replaceBrowserUrl
  // cannot echo a previous conversation id back into the deep-link effect on rapid A->B switches.
  const lastWrittenConvIdRef = useRef<string | null>(initialActiveConvId);

  // Support /ai?panel=providers and /ai?c=<id> deep links (including client-side router.push
  // from global search while /ai is already open), and keep active conversation in the URL.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (panelParam === "providers" && canManageProviders) {
      setShowProviders(true);
      const params = new URLSearchParams(window.location.search);
      params.delete("panel");
      const nextQuery = params.toString();
      replaceBrowserUrl(
        `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ""}${window.location.hash}`,
      );
    }
    if (
      convParam &&
      convParam !== lastWrittenConvIdRef.current &&
      conversationsRef.current.some((c) => c.id === convParam)
    ) {
      lastWrittenConvIdRef.current = convParam;
      setActiveConvId(convParam);
    }
  }, [panelParam, convParam, canManageProviders, setActiveConvId, setShowProviders]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    lastWrittenConvIdRef.current = activeConvId;
    const params = new URLSearchParams(window.location.search);
    if (activeConvId) params.set("c", activeConvId);
    else params.delete("c");
    const nextQuery = params.toString();
    const target = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ""}${window.location.hash}`;
    if (target !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
      replaceBrowserUrl(target);
    }
  }, [activeConvId]);

  return { workspace, initialActiveConvId, highlightActionId };
}

export function useConversationStart({
  initialDraft,
  initialActiveConvId,
  initialPinnedServerId,
  pinnedServerRejected,
  providerCount,
  activeConvId,
  activeConv,
  handleNewConv,
  requestModeForQuickStart,
  addToast,
}: {
  initialDraft: string;
  initialActiveConvId: string | null;
  initialPinnedServerId: string | null;
  pinnedServerRejected: boolean;
  providerCount: number;
  activeConvId: string | null;
  activeConv: ConvItem | null;
  handleNewConv: ReturnType<typeof useAiSendActions>["handleNewConv"];
  requestModeForQuickStart: AutomationModeController["requestMode"];
  addToast: ToastFn;
}) {
  const { t } = useI18n();
  // A ?q= deep link with no open conversation: create one so the draft has
  // somewhere to land (the conv-switch effect applies it after the clears).
  const draftKickRef = useRef(Boolean(initialDraft));
  // A ?server=<id> deep link (the servers page's "Ask AI"): a new conversation pinned to that server. A ?c=
  // link to an existing conversation wins over it.
  const serverKickRef = useRef(initialActiveConvId ? null : initialPinnedServerId);
  useEffect(() => {
    if (!serverKickRef.current || providerCount === 0) return;
    const serverId = serverKickRef.current;
    serverKickRef.current = null;
    // This conversation also takes the ?q= draft.
    draftKickRef.current = false;
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      params.delete("server");
      const nextQuery = params.toString();
      replaceBrowserUrl(`${window.location.pathname}${nextQuery ? `?${nextQuery}` : ""}${window.location.hash}`);
    }
    void handleNewConv({ pinnedServerIds: [serverId] });
  }, [providerCount, handleNewConv]);
  useEffect(() => {
    if (!draftKickRef.current || activeConvId || providerCount === 0) return;
    draftKickRef.current = false;
    void handleNewConv();
  }, [activeConvId, providerCount, handleNewConv]);
  const rejectionShownRef = useRef(false);
  useEffect(() => {
    if (!pinnedServerRejected || rejectionShownRef.current) return;
    rejectionShownRef.current = true;
    addToast("info", t("aiPage.pins.linkedUnavailable"));
  }, [pinnedServerRejected, addToast, t]);

  /* ── Quick start: a new conversation on a server, in a tier ───── */
  // Full auto is never created directly: the conversation starts in Manual and the confirmation dialog (with its
  // duration) opens as soon as it is the open conversation.
  const pendingFullAutoConvRef = useRef<string | null>(null);
  const handleQuickStart = useCallback(async ({ serverId, mode }: QuickStartChoice) => {
    const id = await handleNewConv({
      ...(serverId ? { pinnedServerIds: [serverId] } : {}),
      automationMode: mode === "AUTO" ? "AUTO" : "ASSISTED",
    });
    if (id && mode === "FULL_AUTO") pendingFullAutoConvRef.current = id;
  }, [handleNewConv]);
  useEffect(() => {
    if (!activeConv || pendingFullAutoConvRef.current !== activeConv.id) return;
    pendingFullAutoConvRef.current = null;
    requestModeForQuickStart("FULL_AUTO");
  }, [activeConv, requestModeForQuickStart]);

  return handleQuickStart;
}
