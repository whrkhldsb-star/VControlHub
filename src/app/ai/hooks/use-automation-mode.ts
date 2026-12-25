"use client";

/**
 * `useAutomationMode` — the conversation's AI working mode (Manual / Auto / Full auto): what is requested, what is in effect (platform
 * ceiling, the account's permissions, the Full auto window), and the changes made from the composer switcher
 * and the header. A change is saved at once with PATCH /api/ai/conversations/[id];
 * Full auto first asks for confirmation and a duration.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { clampFullAutoTtlMinutes } from "@/lib/ai/execution-mode-limits";
import { ceilingModeOf } from "@/lib/ai/execution-mode-rules";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ToastFn } from "@/components/toast-provider";

import {
  type AiCapabilities,
  type AutomationMode,
  type EffectiveMode,
  modeLockReason,
  resolveEffectiveMode,
} from "../ai-automation-mode";
import type { ConvItem } from "../ai-types";

/** The sentence that explains why a mode cannot be chosen. */
export function modeLockMessage(
  t: (key: string, vars?: Record<string, string | number>) => string,
  mode: AutomationMode,
  caps: AiCapabilities,
): string | null {
  const reason = modeLockReason(mode, caps);
  if (reason === "platform_ceiling") {
    return t("aiPage.mode.lock.platform_ceiling", { mode: t(`aiPage.mode.${ceilingModeOf(caps.aiMaxAutomationMode)}.label`) });
  }
  if (reason === "missing_permission") {
    const needed = [mode === "FULL_AUTO" ? "ai:action:full-auto" : "ai:action:auto", "command:execute"];
    return t("aiPage.mode.lock.missing_permission", { permission: needed.join(" + ") });
  }
  if (reason === "grant_unavailable") return t("settingsPage.approvalOverrides.preview.degraded");
  return null;
}

export type AutomationModeController = {
  requested: AutomationMode;
  effective: EffectiveMode;
  /** Server tools are on for this conversation: without them no mode applies. */
  hostingEnabled: boolean;
  busy: boolean;
  fullAutoDialogOpen: boolean;
  /** Choose a tier (Full auto opens its confirmation first; choosing it while it is on renews the window). */
  requestMode: (mode: AutomationMode) => void;
  confirmFullAuto: (ttlMinutes: number) => Promise<void>;
  closeFullAutoDialog: () => void;
  /** Back to Manual (ASSISTED) at once. */
  dropToConfirm: () => void;
  /** The header keeps the current countdown but cannot offer a renewal when grants are locked. */
  fullAutoLockMessage: string | null;
};

export function useAutomationMode({
  activeConv,
  caps,
  onConversationUpdated,
  addToast,
}: {
  activeConv: ConvItem | null;
  caps: AiCapabilities;
  /** The conversation as the PATCH returned it. */
  onConversationUpdated: (conversation: ConvItem) => void;
  addToast: ToastFn;
}): AutomationModeController {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [fullAutoScope, setFullAutoScope] = useState<string | null>(null);
  // Read in effects and handlers only: a render that read the clock would differ between server and browser.
  const [now, setNow] = useState<number | null>(null);
  const busyRef = useRef(false);

  const scope = activeConv ? JSON.stringify([activeConv.id, activeConv.pinnedServerIds ?? []]) : null;
  const fullAutoLockMessage = modeLockMessage(t, "FULL_AUTO", caps);
  if (fullAutoScope !== null && (fullAutoScope !== scope || fullAutoLockMessage !== null)) setFullAutoScope(null);

  const requested: AutomationMode = activeConv?.automationMode ?? "ASSISTED";
  const expiresAt = activeConv?.automationModeExpiresAt ?? null;
  const ticking = requested === "FULL_AUTO" && Boolean(expiresAt);

  useEffect(() => {
    if (!ticking) return;
    const update = () => setNow(Date.now());
    const first = setTimeout(update, 0);
    const timer = setInterval(update, 1_000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [ticking, expiresAt]);

  const targetCeiling = activeConv?.automationCeiling ?? null;
  const effective = useMemo(() => {
    const resolved = resolveEffectiveMode({ requested, expiresAt, caps, now: now ?? Number.NEGATIVE_INFINITY, targetCeiling });
    // Until the first tick the window's length is unknown: no countdown, no expiry.
    return now === null ? { ...resolved, remainingMs: null } : resolved;
  }, [caps, expiresAt, now, requested, targetCeiling]);

  const applyMode = useCallback(async (mode: AutomationMode, ttlMinutes?: number): Promise<boolean> => {
    if (!activeConv || busyRef.current) return false;
    const locked = modeLockMessage(t, mode, caps);
    if (locked) {
      addToast("error", locked);
      return false;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      const body: Record<string, unknown> = { automationMode: mode };
      if (mode === "AUTO" || mode === "FULL_AUTO") body.expectedPinnedServerIds = activeConv.pinnedServerIds ?? [];
      if (mode === "FULL_AUTO") {
        const max = caps.maxFullAutoTtlMinutes;
        if (max === null) return false;
        body.automationModeTtlMinutes = clampFullAutoTtlMinutes(ttlMinutes, max);
      }
      // A mode means nothing with the server tools off: choosing one turns them on.
      if (!activeConv.hostingEnabled) body.hostingEnabled = true;
      const data = await api.patch<{ conversation?: ConvItem }>(`/api/ai/conversations/${activeConv.id}`, body);
      if (data?.conversation) onConversationUpdated(data.conversation);
      return true;
    } catch (error) {
      addToast("error", getErrorMessage(error, t("aiPage.mode.changeFailed")));
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [activeConv, addToast, caps, onConversationUpdated, t]);

  const requestMode = useCallback((mode: AutomationMode) => {
    const locked = modeLockMessage(t, mode, caps);
    if (locked) {
      addToast("error", locked);
      return;
    }
    if (mode === "FULL_AUTO") {
      if (!activeConv) return;
      setFullAutoScope(scope);
      return;
    }
    if (mode === effective.effective && mode === requested && activeConv?.hostingEnabled) return;
    void applyMode(mode);
  }, [activeConv, addToast, applyMode, caps, effective.effective, requested, scope, t]);

  const confirmFullAuto = useCallback(async (ttlMinutes: number) => {
    if (!activeConv || fullAutoScope !== scope) {
      setFullAutoScope(null);
      return;
    }
    if (await applyMode("FULL_AUTO", ttlMinutes)) setFullAutoScope(null);
  }, [activeConv, applyMode, fullAutoScope, scope]);

  const closeFullAutoDialog = useCallback(() => {
    if (!busyRef.current) setFullAutoScope(null);
  }, []);

  const dropToConfirm = useCallback(() => {
    void applyMode("ASSISTED");
  }, [applyMode]);

  const fullAutoDialogOpen = Boolean(fullAutoScope && scope === fullAutoScope);

  return {
    requested,
    effective,
    hostingEnabled: Boolean(activeConv?.hostingEnabled),
    busy,
    fullAutoDialogOpen,
    requestMode,
    confirmFullAuto,
    closeFullAutoDialog,
    dropToConfirm,
    fullAutoLockMessage,
  };
}
