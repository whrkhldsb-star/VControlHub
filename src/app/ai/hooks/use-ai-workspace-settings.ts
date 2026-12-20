import { useCallback, useRef, useState } from "react";

import type { ToastFn } from "@/components/toast-provider";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { exportConversationToMarkdown } from "../ai-export";
import type { ModelInfo, Provider } from "../ai-types";
import { useConvSettingsForm } from "./use-conv-settings-form";
import type { UseConversationsResult } from "./use-conversations";
import { useModelCapabilities } from "./use-model-capabilities";
import { useProviderForm } from "./use-provider-form";

export function useAiProviders(
  initialProviders: Provider[],
  { activeConvId, activeConv, refreshConversations }: UseConversationsResult,
  addToast: ToastFn,
) {
  const { t } = useI18n();
  const [providers, setProviders] = useState(initialProviders);
  const [modelList, setModelList] = useState<ModelInfo[]>([]);
  // Set when `modelList` is the provider's saved list because it did not give its own: why.
  const [modelsFallbackReason, setModelsFallbackReason] = useState<string | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState("");

  const activeProvider = activeConv
    ? providers.find((p) => p.id === activeConv.providerId)
    : null;

  const {
    caps: currentModelCaps,
    supportsVision: currentModelSupportsVision,
  } = useModelCapabilities(activeConv?.model, modelList);

  // Fetch models when provider changes
  const modelsFetchGenRef = useRef(0);
  const loadProviderModels = useCallback(async (providerId: string | undefined) => {
    const gen = ++modelsFetchGenRef.current;
    setModelsFallbackReason(null);
    if (!providerId) {
      setModelList([]);
      setModelsLoading(false);
      return;
    }
    setModelsLoading(true);
    try {
      const data = await api.get<{ models?: ModelInfo[]; fallbackReason?: string }>(`/api/ai/models?providerId=${providerId}`);
      if (gen !== modelsFetchGenRef.current) return;
      if (data.models) setModelList(data.models);
      setModelsFallbackReason(data.fallbackReason ?? null);
    } catch {
      if (gen !== modelsFetchGenRef.current) return;
      // Failed to fetch models — show an empty list so the UI remains usable.
      setModelList([]);
    } finally {
      if (gen === modelsFetchGenRef.current) setModelsLoading(false);
    }
  }, []);

  const refreshProviders = useCallback(async () => {
    try {
      const data = await api.get<{ providers?: Provider[] }>("/api/ai/providers");
      if (data.providers) setProviders(data.providers);
    } catch {
      addToast("warning", t("aiPage.listRefreshFailed"));
    }
  }, [addToast, t]);

  const { provForm, setProvForm, handleCreateProvider, creating: creatingProvider } = useProviderForm({
    refreshProviders,
    addToast,
  });

  /** One-step model switch from the chat header pill (PATCH + refresh). */
  const handleQuickSwitchModel = useCallback(
    async (model: string) => {
      if (!activeConvId || !model || model === activeConv?.model) return;
      try {
        await api.patch(`/api/ai/conversations/${activeConvId}`, { model });
        await refreshConversations();
        addToast("success", t("aiPage.modelSwitched", { model }));
      } catch (error) {
        addToast("error", getErrorMessage(error, t("aiPage.saveFailed")));
      }
    },
    [activeConvId, activeConv?.model, refreshConversations, addToast, t],
  );

  /* ── Export conversation to markdown ───────────────────────── */
  const handleExportConversation = () => {
    if (!activeConvId) return;
    void exportConversationToMarkdown({
      conversationId: activeConvId,
      providerName: activeProvider?.name ?? "",
      t,
    }).catch((err) => {
      addToast(
        "error",
        getErrorMessage(err, t("aiPage.exportFailed")),
      );
    });
  };

  return {
    providers,
    activeProvider,
    currentModelCaps,
    modelList,
    loadProviderModels,
    refreshProviders,
    handleQuickSwitchModel,
    handleExportConversation,
    modelSettings: {
      modelList,
      modelsFallbackReason,
      modelsLoading,
      modelDropdownOpen,
      setModelDropdownOpen,
      modelSearch,
      setModelSearch,
      currentModelSupportsVision,
      onRefreshModels: () => activeConv?.providerId && loadProviderModels(activeConv.providerId),
    },
    providerPanel: {
      providers,
      provForm,
      setProvForm,
      creatingProvider,
      onCreateProvider: handleCreateProvider,
      onRefreshProviders: refreshProviders,
    },
  };
}

export function useAiConversationSettings(
  { activeConv, activeConvId, refreshConversations }: UseConversationsResult,
  composerDirty: boolean,
  addToast: ToastFn,
) {
  const [showSettings, setShowSettings] = useState(false);
  /* ── Per-conversation settings PATCH ───────────────────────── */
  const {
    settingsForm,
    setSettingsForm,
    handleSaveSettings,
    resetForm,
    dirty: settingsDirty,
  } = useConvSettingsForm({
    activeConv,
    activeConvId,
    refreshConversations,
    onSaved: () => setShowSettings(false),
    addToast,
  });
  const {
    requestAction: requestSettingsAction,
    requestDiscard: requestCloseSettings,
    discardDialog: settingsDiscardDialog,
  } = useUnsavedChangesGuard({
    dirty: (showSettings && settingsDirty) || composerDirty,
    onDiscard: () => { resetForm(); setShowSettings(false); },
  });

  const closeSettings = () => {
    if (settingsDirty) requestCloseSettings();
    else setShowSettings(false);
  };

  return {
    settingsDirty,
    requestSettingsAction,
    settingsDiscardDialog,
    showSettings,
    setShowSettings,
    closeSettings,
    panel: { settingsForm, setSettingsForm, onSaveSettings: handleSaveSettings },
  };
}
