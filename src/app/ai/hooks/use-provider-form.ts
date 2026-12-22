"use client";

/**
 * `useProviderForm` — owns the create-provider form state plus the
 * `handleCreateProvider` mutation that POSTs to /api/ai/providers and
 * refreshes the parent's provider list on success.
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

  const handleCreateProvider = useCallback(async () => {
    if (creatingRef.current) return;
    if (!provForm.name.trim() || (!provForm.apiKey.trim() && !isLocalOllamaEndpoint(provForm.baseUrl, provForm.type))) {
      addToast("error", t("aiPage.nameAndKeyRequired"));
      return;
    }
    const baseUrl = provForm.baseUrl.trim();
    const models = provForm.availableModels
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean);
    creatingRef.current = true;
    setCreating(true);
    try {
      await api.post("/api/ai/providers", {
        ...provForm,
        defaultModel: provForm.defaultModel.trim() || undefined,
        ...(baseUrl ? { baseUrl } : {}),
        availableModels: models,
      });
      await refreshProviders();
      setProvForm({ ...DEFAULT_PROV_FORM });
      // The form empties and the provider joins the list above it, out of view on a phone: say it worked.
      addToast("success", t("aiPage.providerAdded", { name: provForm.name.trim() }));
    } catch (error) {
      // Provider creation failed: the server's reason (an address it may not call, a name in use) or the plain label.
      addToast("error", getErrorMessage(error, t("aiPage.addProviderFailed")));
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  }, [provForm, refreshProviders, addToast, t]);

  return { provForm, setProvForm, handleCreateProvider, creating };
}
