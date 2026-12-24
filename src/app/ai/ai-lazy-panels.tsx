"use client";

import dynamic from "next/dynamic";

import { retryPanel } from "@/components/lazy-panel";

/**
 * The two panels most visits never open. A dynamic component is fetched when it is first rendered, so they are
 * rendered once they are open. Nothing stands in for them meanwhile: they lie over the page and take no room in it.
 */
const loadSettings = () => import("./ai-settings-panel").then((module) => module.AiSettingsPanel);
const loadProviders = () => import("./ai-provider-panel").then((module) => module.AiProviderPanel);

export const AiSettingsPanelLazy = dynamic(() => loadSettings().catch(() => retryPanel(loadSettings)), { ssr: false, loading: () => null });
export const AiProviderPanelLazy = dynamic(() => loadProviders().catch(() => retryPanel(loadProviders)), { ssr: false, loading: () => null });
