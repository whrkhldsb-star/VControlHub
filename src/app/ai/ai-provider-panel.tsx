"use client";

import { isLocalOllamaEndpoint, providerEndpointChanged, requiresExplicitDefaultModel } from "@/lib/ai/provider-endpoint";
import type { Provider, ModelInfo } from "./ai-types";
import { PROVIDER_TYPES } from "./ai-types";
import { api } from "@/lib/http/api-client";
import { useToast } from "@/components/toast-provider";
import { useI18n } from "@/lib/i18n/use-locale";
import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { Badge, Notice } from "@/components/ui-primitives";
import { RowActions } from "@/components/row-actions-menu";
import { AiProviderFields } from "./ai-provider-fields";
import { modelsForEditing, parseStoredModels } from "./provider-models";

import { ActionButton } from "@/components/action-button";
import { getErrorMessage } from "@/lib/http/error-message";
import type { CreatedProvider } from "./hooks/use-provider-form";
export interface ProviderFormState {
  name: string;
  type: string;
  apiKey: string;
  baseUrl: string;
  defaultModel: string;
  availableModels: string;
  isDefault: boolean;
}

function withFetchedModels(form: ProviderFormState, ids: string[]): ProviderFormState {
  if (!ids.length) return form;
  const current = form.defaultModel.trim();
  const available = new Set([...parseStoredModels(form.availableModels), ...ids]);
  return {
    ...form,
    availableModels: [...available].join(","),
    defaultModel: ids.includes(current) ? current : ids[0]!,
  };
}

interface ProviderPanelProps {
  show: boolean;
  providers: Provider[];
  provForm: ProviderFormState;
  onClose: () => void;
  /** Answers with the provider it made, which the panel then names where the emptied form would stand. */
  onCreateProvider: () => Promise<CreatedProvider | null> | void;
  /** "开始对话" after adding: the panel closes and a conversation starts with that provider. */
  onStartConversation?: (providerId: string | null) => void;
  onDeleteProvider: (id: string) => void;
  onRefreshProviders: () => void;
  setProvForm: React.Dispatch<React.SetStateAction<ProviderFormState>>;
  creatingProvider?: boolean;
}

function useProviderEditor(onRefreshProviders: () => void, onStartEdit: () => void) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [original, setOriginal] = useState<Provider | null>(null);
  const [editForm, setEditForm] = useState<ProviderFormState | null>(null);
  const [saving, setSaving] = useState(false);
  // Models read for the provider being edited (its stored key, or the key and endpoint typed into the form).
  const [editModels, setEditModels] = useState<string[]>([]);
  // Why `editModels` is the list saved earlier: the provider did not give its own (a revoked key, an outage).
  const [editFallback, setEditFallback] = useState<string | null>(null);
  const [editModelsLoading, setEditModelsLoading] = useState(false);
  const editProbeRef = useRef(0);
  const forgetEditModels = () => {
    editProbeRef.current += 1;
    setEditModels([]);
    setEditFallback(null);
    setEditModelsLoading(false);
  };
  const mutationRef = useRef(false);

  /**
   * "Fetch models" while editing. With the endpoint unchanged and no new key typed, the stored key is used
   * (GET /api/ai/models?providerId=); otherwise the form's own endpoint and key are probed, as when adding.
   * Editing used to offer no list at all: a model had to be typed from memory.
   */
  const fetchEditModels = async () => {
    if (!original || !editForm || editModelsLoading) return;
    const typedKey = editForm.apiKey.trim();
    const endpointChanged = providerEndpointChanged(original, editForm);
    if (endpointChanged && !typedKey && !isLocalOllamaEndpoint(editForm.baseUrl, editForm.type)) {
      addToast("error", t("aiPage.apiKeyRequiredHint"));
      return;
    }
    const probe = ++editProbeRef.current;
    setEditModelsLoading(true);
    setEditFallback(null);
    try {
      const baseUrl = editForm.baseUrl.trim();
      const data: { models?: ModelInfo[]; fallbackReason?: string } = endpointChanged || typedKey
        ? await api.post<{ models?: ModelInfo[] }>(
          "/api/ai/models/probe",
          { type: editForm.type, apiKey: typedKey, ...(baseUrl ? { baseUrl } : {}) },
        )
        : await api.get<{ models?: ModelInfo[]; fallbackReason?: string }>(`/api/ai/models?providerId=${encodeURIComponent(original.id)}`);
      if (probe !== editProbeRef.current) return;
      const ids = (Array.isArray(data.models) ? data.models : []).map((model) => model.id).filter(Boolean);
      setEditModels(ids);
      if (data.fallbackReason) {
        // The provider refused or did not answer: say so, and show the saved list only as such.
        setEditFallback(data.fallbackReason);
        return;
      }
      setEditForm((form) => form && withFetchedModels(form, ids));
      addToast("success", ids.length > 0 ? t("aiPage.modelsFetched", { count: ids.length }) : t("aiPage.modelsFetchedEmpty"));
    } catch (e: unknown) {
      if (probe === editProbeRef.current) addToast("error", getErrorMessage(e, t("aiPage.modelsFetchFailed")));
    } finally {
      if (probe === editProbeRef.current) setEditModelsLoading(false);
    }
  };

  /** Make default, disable or enable: one change to one provider, said by toast like every row action without a dialog. */
  const changeProvider = async (provider: Provider, change: { isDefault: true } | { enabled: boolean }, said: string) => {
    if (mutationRef.current) return;
    mutationRef.current = true;
    setSaving(true);
    try {
      await api.patch(`/api/ai/providers/${provider.id}`, change);
      addToast("success", t(said, { name: provider.name }));
      onRefreshProviders();
    } catch (e: unknown) {
      addToast("error", getErrorMessage(e, t("aiPage.providerUpdateFailed")));
    } finally {
      mutationRef.current = false;
      setSaving(false);
    }
  };

  const startEditing = (provider: Provider) => {
    onStartEdit();
    forgetEditModels();
    setOriginal(provider);
    setEditForm({
      name: provider.name,
      type: provider.type,
      apiKey: "",
      baseUrl: provider.baseUrl ?? "",
      defaultModel: provider.defaultModel,
      availableModels: modelsForEditing(provider.availableModels),
      isDefault: provider.isDefault,
    });
  };

  const cancelEditing = () => {
    forgetEditModels();
    setOriginal(null);
    setEditForm(null);
  };

  const saveEditing = async () => {
    if (!original || !editForm || mutationRef.current) return;
    mutationRef.current = true;
    setSaving(true);
    const patchBody: Record<string, string | boolean | string[]> = {};
    if (editForm.name.trim() !== original.name) patchBody.name = editForm.name.trim();
    if (editForm.type !== original.type) patchBody.type = editForm.type;
    if (editForm.baseUrl.trim() !== (original.baseUrl ?? "")) patchBody.baseUrl = editForm.baseUrl.trim();
    const model = editForm.defaultModel.trim();
    if (model && (model !== original.defaultModel || requiresExplicitDefaultModel(editForm.type, original.type))) patchBody.defaultModel = model;
    if (editForm.availableModels !== modelsForEditing(original.availableModels)) patchBody.availableModels = parseStoredModels(editForm.availableModels);
    if (editForm.isDefault !== original.isDefault) patchBody.isDefault = editForm.isDefault;
    const apiKey = editForm.apiKey.trim();
    try {
      await api.patch(`/api/ai/providers/${original.id}`, {
        ...patchBody,
        ...(apiKey && { apiKey, expectedEndpoint: { type: original.type, baseUrl: original.baseUrl ?? "" } }),
      });
      addToast("success", t("aiPage.providerUpdated"));
      cancelEditing();
      onRefreshProviders();
    } catch (e: unknown) {
      addToast("error", getErrorMessage(e, t("aiPage.providerUpdateFailed")));
    } finally {
      mutationRef.current = false;
      setSaving(false);
    }
  };

  return {
    original, editForm, setEditForm, saving, editModels, editModelsLoading, editFallback,
    forgetEditModels, fetchEditModels, changeProvider, startEditing, cancelEditing, saveEditing,
  };
}

export function AiProviderPanel({
  show,
  providers,
  provForm,
  onClose,
  onCreateProvider,
  onStartConversation,
  onDeleteProvider,
  onRefreshProviders,
  setProvForm,
  creatingProvider = false,
}: ProviderPanelProps) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [fetchedModels, setFetchedModels] = useState<ModelInfo[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  // The provider just made, named where its form stood, because on a phone a toast stands far from the button that
  // was pressed. It stays until another provider is to be added or the panel closes.
  const [added, setAdded] = useState<CreatedProvider | null>(null);
  const startRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (added) startRef.current?.focus(); }, [added]);
  const close = () => { setAdded(null); onClose(); };
  const probeRef = useRef<AbortController | null>(null);
  const {
    original, editForm, setEditForm, saving, editModels, editModelsLoading, editFallback,
    forgetEditModels, fetchEditModels, changeProvider, startEditing, cancelEditing, saveEditing,
  } = useProviderEditor(onRefreshProviders, () => {
    probeRef.current?.abort();
    probeRef.current = null;
    setModelsLoading(false);
    setAdded(null);
  });
  const busy = creatingProvider || saving;
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Probe results belong to the current credentials and open panel.
    setFetchedModels([]);
    setModelsLoading(false);
    return () => {
      probeRef.current?.abort();
      probeRef.current = null;
    };
  }, [show, provForm.type, provForm.apiKey, provForm.baseUrl]);
  const modelOptions = useMemo(() => {
    const fromFetch = fetchedModels.map((m) => m.id).filter(Boolean);
    const fromForm = provForm.availableModels.split(",").map((m) => m.trim()).filter(Boolean);
    return Array.from(new Set([...fromFetch, ...fromForm]));
  }, [fetchedModels, provForm.availableModels]);

  const fetchProviderModels = async () => {
    if (probeRef.current) return;
    const baseUrl = provForm.baseUrl.trim();
    if (!provForm.apiKey.trim() && !isLocalOllamaEndpoint(provForm.baseUrl, provForm.type)) {
      addToast("error", t("aiPage.apiKeyRequiredHint"));
      return;
    }
    setModelsLoading(true);
    const probe = new AbortController();
    probeRef.current = probe;
    try {
      const data = await api.post<{ models?: ModelInfo[] }>("/api/ai/models/probe", {
        type: provForm.type,
        apiKey: provForm.apiKey,
        ...(baseUrl ? { baseUrl } : {}),
      }, { signal: probe.signal });
      if (probe.signal.aborted || probeRef.current !== probe) return;
      const models = Array.isArray(data.models) ? data.models : [];
      setFetchedModels(models);
      const ids = models.map((m) => m.id).filter(Boolean);
      setProvForm((form) => withFetchedModels(form, ids));
      addToast("success", ids.length > 0 ? t("aiPage.modelsFetched", { count: ids.length }) : t("aiPage.modelsFetchedEmpty"));
    } catch (e: unknown) {
      if (probe.signal.aborted || probeRef.current !== probe) return;
      addToast("error", getErrorMessage(e, t("aiPage.modelsFetchFailed")));
    } finally {
      if (probeRef.current === probe) {
        probeRef.current = null;
        setModelsLoading(false);
      }
    }
  };

  if (!show) return null;

  return (
    <Dialog
      size="xl"
      open={show}
      onClose={close}
      busy={busy}
      title={t("aiPage.providerPanelTitle")}
      closeLabel={t("aiPage.closeProviderAria")}
    >
          <fieldset disabled={busy} className="min-w-0 space-y-5">
          {providers.length > 0 && (
            <div className="divide-y divide-[var(--border-subtle)]">
              <h4 className="ui-title-caption pb-2">{t("aiPage.addedProviders")}</h4>
              {providers.map((p) => (
                <div key={p.id} className="flex flex-wrap items-center gap-3 py-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm text-[var(--text-primary)] font-medium">{p.name}</span>
                      <Badge tone="neutral">
                        {PROVIDER_TYPES[p.type] || p.type}
                      </Badge>
                      {p.isDefault && <Badge tone="accent">{t("common.default")}</Badge>}
                      {!p.enabled && <Badge tone="danger">{t("aiPage.disabledBadge")}</Badge>}
                    </div>
                    {/* A provider on its type's default endpoint stores no base URL: the line began with a stray separator. */}
                    <p className="mt-1 truncate text-xs leading-5 text-[var(--text-muted)]">{[p.baseUrl, p.defaultModel].filter((part) => Boolean(part?.trim())).join(" · ")}</p>
                  </div>
                  {/* Editing stands on the row; making it the default, disabling and deleting are in its menu. */}
                  <RowActions
                    name={p.name}
                    className="max-sm:ml-auto"
                    primary={{ label: t("common.edit"), onSelect: () => startEditing(p), disabled: busy }}
                    items={[
                      !p.isDefault && p.enabled && {
                        label: t("aiPage.makeDefaultAction"),
                        onSelect: () => void changeProvider(p, { isDefault: true }, "aiPage.providerMadeDefault"),
                        disabled: busy,
                      },
                      !p.enabled && {
                        label: t("aiPage.enableAction"),
                        onSelect: () => void changeProvider(p, { enabled: true }, "aiPage.providerEnabled"),
                        disabled: busy,
                      },
                      p.enabled && {
                        label: t("aiPage.disableAction"),
                        onSelect: () => void changeProvider(p, { enabled: false }, "aiPage.providerDisabled"),
                        disabled: busy,
                        danger: true,
                      },
                      { label: t("common.delete"), onSelect: () => onDeleteProvider(p.id), disabled: busy, danger: true },
                    ]}
                  />
                </div>
              ))}
            </div>
          )}

          {editForm ? (
            <form className="space-y-4 border-t border-[var(--border-subtle)] pt-4" onSubmit={(event) => { event.preventDefault(); void saveEditing(); }}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="ui-title-group">{t("aiPage.editProviderTitle")}</h4>
                <ActionButton type="button" variant="ghost" onClick={cancelEditing}>{t("aiPage.cancelEditing")}</ActionButton>
              </div>
              <AiProviderFields form={editForm} editing originalType={original?.type}
                keyRequired={!original || providerEndpointChanged(original, editForm)} models={editModels}
                onChange={(patch) => {
                  if ("apiKey" in patch || "baseUrl" in patch || "type" in patch) forgetEditModels();
                  setEditForm((form) => form && { ...form, ...patch });
                }} />
              <div data-inset className="space-y-2 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm text-[var(--text-secondary)]">{t("aiPage.modelListLabel")}</span>
                  <ActionButton type="button" variant="secondary" onClick={() => void fetchEditModels()} disabled={editModelsLoading}>
                    {editModelsLoading ? t("aiPage.fetchingModels") : t("aiPage.fetchModels")}
                  </ActionButton>
                </div>
                {editFallback ? <Notice tone="danger" compact title={editFallback}>{t("aiPage.modelsFallback")}</Notice> : null}
                {editModels.length > 0 && <p className="max-h-24 overflow-y-auto break-words text-xs leading-5 text-[var(--text-secondary)]">{editModels.length > 20 ? t("aiPage.modelsMore", { models: editModels.slice(0, 20).join(t("common.listSeparator")), more: editModels.length - 20 }) : editModels.join(t("common.listSeparator"))}</p>}
              </div>
              <ActionButton type="submit" disabled={busy || editModelsLoading} className="w-full">{t("common.saveChanges")}</ActionButton>
            </form>
          ) : added ? (
            <div className="space-y-3 border-t border-[var(--border-subtle)] pt-4">
              <Notice tone="success" title={t("aiPage.providerAdded", { name: added.name })}>{t("aiPage.providerAddedNext")}</Notice>
              <div className="flex flex-wrap gap-2 max-sm:flex-col">
                <ActionButton ref={startRef} variant="primary" onClick={() => { close(); onStartConversation?.(added.id); }}>{t("aiPage.quickStart.start")}</ActionButton>
                <ActionButton variant="secondary" onClick={() => setAdded(null)}>{t("aiPage.addAnotherProvider")}</ActionButton>
              </div>
            </div>
          ) : (
            <form className="space-y-4" onSubmit={(event) => {
              event.preventDefault();
              void Promise.resolve(onCreateProvider()).then((created) => { if (created) setAdded(created); });
            }}>
              <h4 className="ui-title-group">{t("aiPage.addNewProvider")}</h4>
              <AiProviderFields form={provForm} models={modelOptions} onChange={(patch) => setProvForm((form) => ({ ...form, ...patch }))} />
              <div data-inset className="space-y-2 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm text-[var(--text-secondary)]">{t("aiPage.modelListLabel")}</span>
                  <ActionButton type="button" variant="secondary" onClick={fetchProviderModels} disabled={modelsLoading}>
                    {modelsLoading ? t("aiPage.fetchingModels") : t("aiPage.fetchModels")}
                  </ActionButton>
                </div>
                {modelOptions.length > 0 && <p className="max-h-24 overflow-y-auto break-words text-xs leading-5 text-[var(--text-secondary)]">{modelOptions.length > 20 ? t("aiPage.modelsMore", { models: modelOptions.slice(0, 20).join(t("common.listSeparator")), more: modelOptions.length - 20 }) : modelOptions.join(t("common.listSeparator"))}</p>}
              </div>
              <ActionButton type="submit" disabled={busy || modelsLoading} className="w-full">
                {creatingProvider ? t("aiPage.processing") : t("aiPage.addProviderButton")}
              </ActionButton>
            </form>
          )}
          </fieldset>
    </Dialog>
  );
}
