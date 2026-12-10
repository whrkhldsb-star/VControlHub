"use client";

import { isLocalOllamaEndpoint, providerEndpointChanged, requiresExplicitDefaultModel } from "@/lib/ai/provider-endpoint";
import type { Provider, ModelInfo } from "./ai-types";
import { PROVIDER_TYPES } from "./ai-types";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { useToast } from "@/components/toast-provider";
import { useI18n } from "@/lib/i18n/use-locale";
import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { Badge, IconButton } from "@/components/ui-primitives";
import { Pencil, Trash2 } from "@/components/icons";
import { AiProviderFields } from "./ai-provider-fields";
import { modelsForEditing, parseStoredModels } from "./provider-models";

import { ActionButton } from "@/components/action-button";
import { getErrorMessage } from "@/lib/http/error-message";
export interface ProviderFormState {
  name: string;
  type: string;
  apiKey: string;
  baseUrl: string;
  defaultModel: string;
  availableModels: string;
  isDefault: boolean;
}

interface ProviderPanelProps {
  show: boolean;
  providers: Provider[];
  provForm: ProviderFormState;
  onClose: () => void;
  onCreateProvider: () => void;
  onDeleteProvider: (id: string) => void;
  onRefreshProviders: () => void;
  setProvForm: React.Dispatch<React.SetStateAction<ProviderFormState>>;
  creatingProvider?: boolean;
}

export function AiProviderPanel({
  show,
  providers,
  provForm,
  onClose,
  onCreateProvider,
  onDeleteProvider,
  onRefreshProviders,
  setProvForm,
  creatingProvider = false,
}: ProviderPanelProps) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [fetchedModels, setFetchedModels] = useState<ModelInfo[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [original, setOriginal] = useState<Provider | null>(null);
  const [editForm, setEditForm] = useState<ProviderFormState | null>(null);
  const [saving, setSaving] = useState(false);
  // Models read for the provider being edited (its stored key, or the key and endpoint typed into the form).
  const [editModels, setEditModels] = useState<string[]>([]);
  const [editModelsLoading, setEditModelsLoading] = useState(false);
  const editProbeRef = useRef(0);
  const mutationRef = useRef(false);
  const probeRef = useRef<AbortController | null>(null);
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
      const data = await csrfFetch("/api/ai/models/probe", {
        method: "POST",
        signal: probe.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: provForm.type,
          apiKey: provForm.apiKey,
          ...(baseUrl ? { baseUrl } : {}),
        }),
      });
      if (probe.signal.aborted || probeRef.current !== probe) return;
      const models = Array.isArray(data.models) ? data.models as ModelInfo[] : [];
      setFetchedModels(models);
      const ids = models.map((m) => m.id).filter(Boolean);
      setProvForm((f) => {
        const existing = f.availableModels.split(",").map((m) => m.trim()).filter(Boolean);
        const merged = Array.from(new Set([...existing, ...ids]));
        return {
          ...f,
          availableModels: merged.join(","),
          defaultModel: f.defaultModel.trim() || ids[0] || "",
        };
      });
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
    try {
      const baseUrl = editForm.baseUrl.trim();
      const data = endpointChanged || typedKey
        ? await csrfFetch("/api/ai/models/probe", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ type: editForm.type, apiKey: typedKey, ...(baseUrl ? { baseUrl } : {}) }),
          })
        : await csrfFetch(`/api/ai/models?providerId=${encodeURIComponent(original.id)}`);
      if (probe !== editProbeRef.current) return;
      const ids = (Array.isArray(data.models) ? data.models as ModelInfo[] : []).map((model) => model.id).filter(Boolean);
      setEditModels(ids);
      setEditForm((form) => {
        if (!form) return form;
        const existing = form.availableModels.split(",").map((model) => model.trim()).filter(Boolean);
        return {
          ...form,
          availableModels: Array.from(new Set([...existing, ...ids])).join(","),
          defaultModel: form.defaultModel.trim() || ids[0] || "",
        };
      });
      addToast("success", ids.length > 0 ? t("aiPage.modelsFetched", { count: ids.length }) : t("aiPage.modelsFetchedEmpty"));
    } catch (e: unknown) {
      if (probe === editProbeRef.current) addToast("error", getErrorMessage(e, t("aiPage.modelsFetchFailed")));
    } finally {
      if (probe === editProbeRef.current) setEditModelsLoading(false);
    }
  };

  const startEditing = (provider: Provider) => {
    probeRef.current?.abort();
    probeRef.current = null;
    setModelsLoading(false);
    editProbeRef.current += 1;
    setEditModels([]);
    setEditModelsLoading(false);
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
    editProbeRef.current += 1;
    setEditModels([]);
    setEditModelsLoading(false);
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
      await csrfFetch(`/api/ai/providers/${original.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...patchBody,
          ...(apiKey && { apiKey, expectedEndpoint: { type: original.type, baseUrl: original.baseUrl ?? "" } }),
        }),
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

  if (!show) return null;

  return (
    <Dialog
      size="xl"
      open={show}
      onClose={onClose}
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
                  <div className="flex items-center gap-2 flex-shrink-0 max-sm:justify-end">
                    <ActionButton
                      size="sm"
                      variant={p.enabled ? "warning" : "success"}
                      onClick={async () => {
                        if (mutationRef.current) return;
                        mutationRef.current = true;
                        setSaving(true);
                        try {
                          await csrfFetch(`/api/ai/providers/${p.id}`, {
                            method: "PATCH",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ enabled: !p.enabled }),
                          });
                          onRefreshProviders();
                        } catch (e: unknown) {
                          addToast("error", getErrorMessage(e, t("aiPage.providerUpdateFailed")));
                        } finally {
                          mutationRef.current = false;
                          setSaving(false);
                        }
                      }}
                    >
                      {p.enabled ? t("aiPage.disableAction") : t("aiPage.enableAction")}
                    </ActionButton>
                    <IconButton
                      onClick={() => startEditing(p)}
                      tone="accent"
                      label={t("aiPage.editProviderAria", { name: p.name })}
                    >
                      <Pencil size={16} aria-hidden />
                    </IconButton>
                    <IconButton
                      onClick={() => onDeleteProvider(p.id)}
                      tone="danger"
                      label={t("aiPage.deleteProviderAria2", { name: p.name })}
                    >
                      <Trash2 size={16} aria-hidden />
                    </IconButton>
                  </div>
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
              <AiProviderFields form={editForm} editing originalType={original?.type} keyRequired={!original || providerEndpointChanged(original, editForm)} models={editModels.length > 0 ? Array.from(new Set([editForm.defaultModel.trim(), ...editModels].filter(Boolean))) : []} onChange={(patch) => setEditForm((form) => form ? { ...form, ...patch } : form)} />
              <div data-inset className="space-y-2 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm text-[var(--text-secondary)]">{t("aiPage.modelListLabel")}</span>
                  <ActionButton type="button" variant="secondary" onClick={() => void fetchEditModels()} disabled={editModelsLoading}>
                    {editModelsLoading ? t("aiPage.fetchingModels") : t("aiPage.fetchModels")}
                  </ActionButton>
                </div>
                {editModels.length > 0 && <p className="max-h-24 overflow-y-auto break-words text-xs leading-5 text-[var(--text-secondary)]">{editModels.length > 20 ? t("aiPage.modelsMore", { models: editModels.slice(0, 20).join(t("common.listSeparator")), more: editModels.length - 20 }) : editModels.join(t("common.listSeparator"))}</p>}
              </div>
              <ActionButton type="submit" disabled={busy} className="w-full">{t("common.saveChanges")}</ActionButton>
            </form>
          ) : (
            <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); onCreateProvider(); }}>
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
              <ActionButton type="submit" disabled={busy} className="w-full">
                {creatingProvider ? t("aiPage.processing") : t("aiPage.addProviderButton")}
              </ActionButton>
            </form>
          )}
          </fieldset>
    </Dialog>
  );
}
