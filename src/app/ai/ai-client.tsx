"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { useToast } from "@/components/toast-provider";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";

import { AiAttachmentsPreview } from "./ai-attachments-preview";
import { type AiCapabilities, DEFAULT_AI_CAPABILITIES, startingTier } from "./ai-automation-mode";
import { AiChatHeader } from "./ai-chat-header";
import { AiComposerToolbar } from "./ai-composer-toolbar";
import { AiEmptyState } from "./ai-empty-state";
import { attachmentCapabilities } from "./ai-file-helpers";
import { AiInputArea } from "./ai-input-area";
import { AiProviderPanelLazy, AiSettingsPanelLazy } from "./ai-lazy-panels";
import { AiMessageList } from "./ai-message-list";
import { AiSidebar } from "./ai-sidebar";
import { AiWorkspaceDialogs } from "./ai-workspace-dialogs";
import type { AiServerOption, ConvItem, Provider, ToolApprovalNeeded } from "./ai-types";
import type { ApprovalDecisionOptions } from "./hooks/use-ai-chat-stream";
import { useAiComposer } from "./hooks/use-ai-composer";
import { useAiConfirmAction } from "./hooks/use-ai-confirm-action";
import { useAiContinuation } from "./hooks/use-ai-continuation";
import { useAiNavigation, useConversationStart } from "./hooks/use-ai-navigation";
import { useAiTrackedChat } from "./hooks/use-ai-tracked-chat";
import { useAiConversationSettings, useAiProviders } from "./hooks/use-ai-workspace-settings";
import { useAutomationMode } from "./hooks/use-automation-mode";
import { useConvRename } from "./hooks/use-conv-rename";
import { usePinnedServers } from "./hooks/use-pinned-servers";

const NO_SERVERS: AiServerOption[] = [];

type AiClientProps = {
  initialProviders: Provider[];
  initialConversations: ConvItem[];
  /** Prefilled composer text (e.g. ?q= "Ask AI" deep links from ops pages). */
  initialDraft?: string;
  canManageProviders?: boolean;
  /** What this account may do with the assistant (modes, execution, review), resolved on the server. */
  capabilities?: AiCapabilities;
  /** Servers the pinned-server picker offers (`server:read` only). */
  servers?: AiServerOption[];
  /** `/ai?server=<id>`: a new conversation starts pinned to this server. */
  initialPinnedServerId?: string | null;
  /** `?server=` named a server this account cannot reach: say it was not pinned. */
  pinnedServerRejected?: boolean;
};

function useConversationLeaveGuard(working: boolean) {
  const [pendingLeave, setPendingLeave] = useState<{ run: () => void } | null>(null);
  const leaveGuarded = useCallback((run: () => void) => {
    if (working) setPendingLeave({ run });
    else run();
  }, [working]);
  useEffect(() => {
    if (!working || typeof window === "undefined") return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Chromium only shows its prompt when a return value is set.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [working]);
  return { pendingLeave, setPendingLeave, leaveGuarded };
}

/** The chat workspace owns navigation guards and coordinates streaming, approvals and continuation. */
function useChatWorkspace({
  initialProviders,
  initialConversations,
  initialDraft = "",
  canManageProviders = false,
  capabilities = DEFAULT_AI_CAPABILITIES,
  initialPinnedServerId = null,
  pinnedServerRejected = false,
}: AiClientProps) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [showProviders, setShowProviders] = useState(false);
  // Fetched when it is opened first; it stays then, because it keeps a half-edited provider while it is closed.
  const [providersOpened, setProvidersOpened] = useState(false);
  if (showProviders && !providersOpened) setProvidersOpened(true);
  const [showSidebar, setShowSidebar] = useState(false);
  const [dismissedCapNotice, setDismissedCapNotice] = useState<string | null>(null);
  const { workspace: navigation, initialActiveConvId, highlightActionId } = useAiNavigation({
    initialConversations,
    canManageProviders,
    setShowProviders,
  });
  const refreshList = navigation.refreshConversations;
  const workspace = {
    ...navigation,
    refreshConversations: useCallback(async () => {
      try { await refreshList(); }
      catch { addToast("warning", t("aiPage.listRefreshFailed")); }
    }, [refreshList, addToast, t]),
  };
  const {
    conversations, activeConvId, setActiveConvId, activeConv, messages, messagesLoaded,
    setMessages, refreshConversations, upsertConversation,
  } = workspace;
  const tier = startingTier(capabilities, conversations[0]);
  const provider = useAiProviders(initialProviders, workspace, addToast);
  const { providers, currentModelCaps, loadProviderModels, refreshProviders } = provider;
  const { stream, tracker, pendingApprovals } = useAiTrackedChat(workspace, addToast);
  const { track } = tracker;
  const { streaming, continueConversation, clearConversationStream, decideApproval } = stream;

  // Set once the continuation hook exists (it is created after the send actions it depends on).
  const resetAutoBudgetRef = useRef<() => void>(() => undefined);
  /** Confirm / reject a card, then follow what it led to: a run (live output, then the answer continues) or a review. */
  const handleApproval = useCallback(
    async (approval: ToolApprovalNeeded, action: "confirm" | "reject", options?: ApprovalDecisionOptions) => {
      // A confirmation is the user stepping in: auto-continue's budget (three in a row with nobody at the
      // keyboard) starts again. A plan confirmed step by step used to stop after its third step all the same.
      if (action === "confirm") resetAutoBudgetRef.current();
      const outcome = await decideApproval(approval, action, options);
      if (!outcome || !outcome.conversationId) return;
      if (outcome.kind === "executing") {
        track({ actionId: outcome.actionId, conversationId: outcome.conversationId, mode: "run", commandRequestId: outcome.commandRequestId, autoContinue: true });
      } else if (outcome.kind === "review") {
        track({ actionId: outcome.actionId, conversationId: outcome.conversationId, mode: "review", commandRequestId: outcome.commandRequestId });
      }
    },
    [decideApproval, track],
  );

  const composer = useAiComposer({
    workspace,
    stream,
    initialDraft,
    providers,
    openProviderPanel: canManageProviders ? () => setShowProviders(true) : undefined,
    currentModelCaps,
    serverToolsByDefault: capabilities.canUseServerTools === true,
    startingTier: tier,
    addToast,
  });
  const { composerDirty, handleNewConv, resetDraft, sendDraft } = composer;

  // Clear drafts and in-flight attachment reads only when switching conversations.
  const prevConvIdRef = useRef(activeConvId);
  useEffect(() => {
    if (prevConvIdRef.current === activeConvId) return;
    prevConvIdRef.current = activeConvId;
    resetDraft();
  }, [activeConvId, resetDraft]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the width of the window is known in the browser only
    setShowSidebar(window.matchMedia("(min-width: 768px)").matches);
  }, []);

  useEffect(() => {
    void loadProviderModels(activeConv?.providerId);
  }, [activeConv?.providerId, loadProviderModels]);

  const confirm = useAiConfirmAction({
    activeConvId,
    activeConvProviderId: activeConv?.providerId,
    clearActiveConv: () => setActiveConvId(null),
    removeConversation: workspace.removeConversation,
    refreshConversations,
    refreshProviders,
    clearMessages: () => {
      clearConversationStream();
      composer.clearUnsent();
      setMessages([]);
    },
  });

  const rename = useConvRename({
    activeConvId,
    refreshConversations,
    addToast,
  });

  /* ── Working mode and pinned servers ───────────────────────── */
  const automation = useAutomationMode({
    activeConv,
    caps: capabilities,
    onConversationUpdated: upsertConversation,
    addToast,
  });
  const pins = usePinnedServers({
    activeConv,
    onConversationUpdated: upsertConversation,
    addToast,
    canUseServerTools: capabilities.canUseServerTools === true,
  });

  const continuation = useAiContinuation({
    activeConvId,
    messages,
    tracked: tracker.tracked,
    streaming,
    composerDirty,
    continueConversation,
    // Full auto finishes a multi-step job by itself: up to ten continuations in a row instead of three.
    mode: automation.hostingEnabled ? automation.effective.effective : null,
  });
  const { resetAutoBudget } = continuation;
  useEffect(() => {
    resetAutoBudgetRef.current = resetAutoBudget;
  }, [resetAutoBudget]);

  /* ── Leaving while the assistant works ─────────────────────── */
  // A stream that is open, or a command the page follows to continue the answer afterwards: both end silently
  // when the conversation is left (the stream is aborted, nothing continues the answer). The user is asked first,
  // and the browser asks before the page itself is closed or reloaded.
  const followedRun = Object.values(tracker.tracked).some((action) => action.phase !== "settled" && action.autoContinue === true);
  const working = streaming || followedRun;
  const guard = useConversationLeaveGuard(working);

  // A message from the user is a fresh start for auto-continue's budget.
  const handleSend = useCallback(() => {
    resetAutoBudget();
    void sendDraft();
  }, [resetAutoBudget, sendDraft]);

  const handleQuickStart = useConversationStart({
    initialDraft,
    initialActiveConvId,
    initialPinnedServerId,
    pinnedServerRejected,
    providerCount: providers.length,
    activeConvId,
    activeConv,
    handleNewConv,
    requestModeForQuickStart: automation.requestMode,
    addToast,
  });
  const settings = useAiConversationSettings(workspace, composerDirty, addToast);
  const { showSettings } = settings;
  // Nothing was asked in the open conversation yet: it already is the new one.
  const unused = !working && !showSettings && messagesLoaded && messages.length === 0
    && activeConv?.untitled === true && !activeConv.pinnedServerIds?.length;

  return {
    workspace, highlightActionId, tier, provider, stream, tracker, pendingApprovals, composer,
    confirm, rename, automation, pins, continuation, guard, settings, unused,
    handleApproval, handleSend, handleQuickStart,
    showProviders, setShowProviders, providersOpened, showSidebar, setShowSidebar,
    dismissedCapNotice, setDismissedCapNotice,
  };
}

export function AiClient(props: AiClientProps) {
  const { canManageProviders = false, capabilities = DEFAULT_AI_CAPABILITIES, servers = NO_SERVERS } = props;
  const { t } = useI18n();
  const {
    workspace, highlightActionId, tier, provider, stream, tracker, pendingApprovals, composer,
    confirm, rename, automation, pins, continuation, guard, settings, unused,
    handleApproval, handleSend, handleQuickStart,
    showProviders, setShowProviders, providersOpened, showSidebar, setShowSidebar,
    dismissedCapNotice, setDismissedCapNotice,
  } = useChatWorkspace(props);
  const { conversations, activeConvId, setActiveConvId, activeConv, messages, messagesError, retryMessages } = workspace;
  const { providers, activeProvider, currentModelCaps } = provider;
  const { composerDirty, handleNewConv } = composer;
  const { streaming } = stream;
  const { pendingLeave, setPendingLeave, leaveGuarded } = guard;
  const { showSettings, setShowSettings, settingsDirty, requestSettingsAction, closeSettings } = settings;

  return (
    <div
      data-ai-workspace
      // Fills what the shell leaves under its top bar and banners and above the phone's tab bar. Nothing outside it
      // scrolls, so following the transcript can never pull the page up, and no minimum height pushes it past a
      // phone's keyboard.
      data-fills-screen
      className="flex min-h-0 overflow-hidden bg-[var(--page-bg)]"
    >
      <AiWorkspaceDialogs
        confirm={confirm}
        pendingLeave={pendingLeave}
        clearPendingLeave={() => setPendingLeave(null)}
        streaming={streaming}
        automation={automation}
        hasConversation={Boolean(activeConv)}
        capabilities={capabilities}
        pinnedServerNames={activeConv?.pinnedServerNames ?? []}
        rename={rename}
      />
      <AiSidebar
        showSidebar={showSidebar}
        conversations={conversations}
        activeConvId={activeConvId}
        namesPage={!activeConv}
        onNewConv={() => {
          if (unused) composer.inputProps.textareaRef.current?.focus();
          else leaveGuarded(() => requestSettingsAction(() => {
            setShowSettings(false);
            void handleNewConv();
          }));
        }}
        onSelectConv={(id) => {
          if (id === activeConvId) return;
          leaveGuarded(() => requestSettingsAction(() => {
            setShowSettings(false);
            setActiveConvId(id);
          }));
        }}
        onDeleteConv={(id) => {
          const openDeleteConfirm = () => {
            setShowSettings(false);
            const target = conversations.find((conv) => conv.id === id);
            confirm.open({
              type: "delete-conversation",
              id,
              title: target?.title ?? t("aiPage.fallbackConvName"),
            });
          };
          if ((showSettings && settingsDirty) || (composerDirty && id === activeConvId)) {
            requestSettingsAction(openDeleteConfirm);
          } else {
            openDeleteConfirm();
          }
        }}
        onToggleSidebar={setShowSidebar}
        onToggleProviders={canManageProviders ? () => setShowProviders(!showProviders) : undefined}
      />
      {/* The chat column: `min-h-0` and `overflow-hidden`, so the transcript is the one thing that scrolls and
          neither it nor the settings sheet can stretch the column past the workspace. */}
      <div data-ai-chat-column="" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {activeConv ? (
          <>
            <AiChatHeader
              activeConv={activeConv}
              activeProvider={activeProvider ?? null}
              currentModelCaps={currentModelCaps}
              modelList={provider.modelList}
              modelsFallbackReason={provider.modelSettings.modelsFallbackReason}
              onQuickSwitchModel={(model) => void provider.handleQuickSwitchModel(model)}
              sidebarShown={showSidebar}
              onToggleSidebar={() => setShowSidebar(true)}
              settingsOpen={showSettings}
              onToggleSettings={() => {
                if (showSettings) closeSettings();
                else setShowSettings(true);
              }}
              onClearMessages={() => confirm.open({ type: "clear-messages" })}
              onRenameConv={() => rename.openWith(activeConv.title)}
              onExportConv={provider.handleExportConversation}
              automation={automation}
            />
            {/* The settings open as a sheet over the top of the transcript: the transcript keeps its size. */}
            <div className="relative flex min-h-0 flex-1 flex-col">
              {showSettings ? <AiSettingsPanelLazy
                {...settings.panel}
                {...provider.modelSettings}
                currentMode={automation.hostingEnabled ? automation.effective.effective : null}
                onClose={closeSettings}
              /> : null}
              <AiMessageList
                messages={messages}
                unsent={composer.unsent && { ...composer.unsent, retry: handleSend }}
                streaming={streaming}
                streamContent={stream.streamContent}
                streamReasoning={stream.streamReasoning}
                streamSteps={stream.streamSteps}
                streamWriting={stream.streamWriting}
                pendingApprovals={pendingApprovals}
                approvalBusyById={stream.approvalBusyById}
                onApproval={(approval, action, options) => action === "recheck"
                  ? void stream.recheckApproval(approval)
                  : void handleApproval(approval, action, options)}
                currentModelCaps={attachmentCapabilities(currentModelCaps, activeConv.provider?.type, activeConv.enableVision)}
                conversationKey={activeConvId}
                onDrop={composer.handleDrop}
                onDragOver={composer.handleDragOver}
                onRegenerate={composer.handleRegenerate}
                onRetry={stream.retryFailedMessage}
                loadError={messagesError ? getErrorMessage(messagesError, t("aiPage.historyLoadFailed")) : null}
                onRetryLoad={retryMessages}
                capabilities={capabilities}
                trackedActions={tracker.tracked}
                onCancelAction={tracker.cancel}
                onRollbackAction={tracker.rollback}
                rollbackById={tracker.rollbackById}
                continuation={continuation}
                highlightActionId={highlightActionId}
              />
            </div>
            <AiAttachmentsPreview enableVision={activeConv.enableVision} {...composer.previewProps} />
            <AiInputArea
              {...composer.inputProps}
              activeConv={activeConv}
              handleSend={handleSend}
              toolbar={
                <AiComposerToolbar
                  activeConvId={activeConvId}
                  automation={automation}
                  capabilities={capabilities}
                  servers={servers}
                  pins={pins}
                  dismissedCapNotice={dismissedCapNotice}
                  setDismissedCapNotice={setDismissedCapNotice}
                />
              }
            />
          </>
        ) : (
          <AiEmptyState
            hasProviders={providers.length > 0}
            sidebarShown={showSidebar}
            onOpenProviders={canManageProviders ? () => setShowProviders(true) : undefined}
            onNewConv={() => void handleNewConv()}
            onQuickStart={(choice) => void handleQuickStart(choice)}
            servers={servers}
            capabilities={capabilities}
            startingTier={tier}
            onOpenSidebar={() => setShowSidebar(true)}
            onExample={(prompt, choice) => composer.handleExample(prompt, choice ? () => handleQuickStart(choice) : undefined)}
          />
        )}
      </div>

      {canManageProviders && providersOpened && <AiProviderPanelLazy
        show={showProviders}
        {...provider.providerPanel}
        onClose={() => setShowProviders(false)}
        onStartConversation={(providerId) => leaveGuarded(() => requestSettingsAction(() => {
          setShowSettings(false);
          void handleNewConv(providerId ? { providerId } : undefined);
        }))}
        onDeleteProvider={(id) => {
          const target = providers.find((p) => p.id === id);
          confirm.open({
            type: "delete-provider",
            id,
            name: target?.name ?? t("aiPage.fallbackProviderName"),
          });
        }}
      />}
      {settings.settingsDiscardDialog}
    </div>
  );
}
