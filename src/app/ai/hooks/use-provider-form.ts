"use client";

/**
 * `useProviderForm` — owns the create-provider form state plus the
 * `handleCreateProvider` mutation that POSTs to /api/ai/providers and
 * refreshes the parent's provider list on success. It answers with the
 * provider it made: the panel says so in place of the emptied form.
 *
 * Extracted from ai-client.tsx.
 */
import { isLocalOllamaEndpoint } from "@/lib/ai/provider-endpoint";
import { useCallback, useRef, useState } from "react";

import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { DEFAULT_PROV_FORM } from "../ai-types";
import type { ToastFn } from "@/components/toast-provider";

/** The provider just made; `id` is absent only when the server's answer did not carry it. */
export type CreatedProvider = { id: string | null; name: string };

export function useProviderForm({
  refreshProviders,
  addToast,
}: {
  refreshProviders: () => Promise<void> | void;
  addToast: ToastFn;
}) {
  const { t } = useI18n();
  const [provForm, setProvForm] = useState(DEFAULT_PROV_FORM);
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);

  const handleCreateProvider = useCallback(async (): Promise<CreatedProvider | null> => {
    if (creatingRef.current) return null;
    if (!provForm.name.trim() || (!provForm.apiKey.trim() && !isLocalOllamaEndpoint(provForm.baseUrl, provForm.type))) {
      addToast("error", t("aiPage.nameAndKeyRequired"));
      return null;
    }
    const baseUrl = provForm.baseUrl.trim();
    const models = provForm.availableModels
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean);
    creatingRef.current = true;
    setCreating(true);
    try {
      const data = await api.post<{ provider?: { id?: string; name?: string } }>("/api/ai/providers", {
        ...provForm,
        defaultModel: provForm.defaultModel.trim() || undefined,
        ...(baseUrl ? { baseUrl } : {}),
        availableModels: models,
      });
      await refreshProviders();
      setProvForm({ ...DEFAULT_PROV_FORM });
      return { id: data?.provider?.id ?? null, name: data?.provider?.name ?? provForm.name.trim() };
    } catch (error) {
      // Provider creation failed: the server's reason (an address it may not call, a name in use) or the plain label.
      addToast("error", getErrorMessage(error, t("aiPage.addProviderFailed")));
      return null;
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  }, [provForm, refreshProviders, addToast, t]);

  return { provForm, setProvForm, handleCreateProvider, creating };
}
