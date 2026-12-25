"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { parseQuickKeyPresets, quickKeyPresetsToEntries, serializeQuickKeyPresets, type QuickKeyPreset } from "@/components/ssh-quick-keys";
import { writeLocalStorageValue } from "@/lib/browser-storage";
import { useBrowserStorageSnapshot } from "@/lib/hooks/use-browser-storage-snapshot";

/**
 * Commands that carry or prompt for a secret are not kept in the visible
 * history: password changes, `su`, inline `-p`/`--password`, env assignments of
 * keys/tokens, URLs with embedded credentials, Authorization headers.
 */
const SENSITIVE_COMMAND_PATTERN = /(^|[\s;&|(])(sudo\s+(?:-\S+\s+)*)?(passwd|chpasswd|su|sshpass|htpasswd|mysqladmin\s+password)(\s|$)|(^|\s)(-p\S+|--password(=|\s)|-P\s|--token(=|\s)|--secret(=|\s))|\b(PASS(WORD)?|TOKEN|SECRET|API_KEY|PRIVATE_KEY|AWS_[A-Z_]*KEY)\s*=|:\/\/[^\s/@]+:[^\s/@]+@|Authorization:\s*\S+/i;
export function favoriteCommandsKey(userId: string | undefined, teamId: string | undefined) {
  return userId && teamId !== undefined ? `ssh-favorite-commands:${JSON.stringify([userId, teamId])}` : null;
}
const QUICK_KEY_PRESETS_KEY = "ssh-quick-key-presets";

function currentFavoriteKey() {
  if (typeof document === "undefined") return null;
  const { preferencesUser, preferencesTeam } = document.documentElement.dataset;
  return favoriteCommandsKey(preferencesUser, preferencesTeam);
}

function readQuickKeyPresets(storage: Storage): string | null {
  return storage.getItem(QUICK_KEY_PRESETS_KEY);
}

function parseFavoriteCommands(raw: string | null): string[] {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? parsed : [];
  } catch {
    return [];
  }
}

/** The command panel's own lists: favorites (per account and customer), this page's history, custom key presets. */
export function useTerminalShortcuts() {
  const [commandHistory, setCommandHistory] = useState<string[]>([]);
  const clearCommandHistory = useCallback(() => setCommandHistory([]), []);
  const favoriteKey = currentFavoriteKey();
  useEffect(() => {
    // compat(remove by 2027-06-30): favorites of the whole origin, which belong to no account and are not taken over.
    try { window.localStorage.removeItem("ssh-favorite-commands"); } catch { /* Storage may be disabled. */ }
  }, [favoriteKey]);
  const readFavorites = useCallback((storage: Storage) => favoriteKey && currentFavoriteKey() === favoriteKey ? storage.getItem(favoriteKey) : null, [favoriteKey]);
  const storedFavoriteCommands = useBrowserStorageSnapshot(favoriteKey ?? "", readFavorites, null);
  const favoriteCommands = useMemo(() => parseFavoriteCommands(storedFavoriteCommands), [storedFavoriteCommands]);
  const [newFavorite, setNewFavorite] = useState("");
  const storedQuickKeyPresets = useBrowserStorageSnapshot(QUICK_KEY_PRESETS_KEY, readQuickKeyPresets, null);
  const quickKeyPresets = useMemo(() => parseQuickKeyPresets(storedQuickKeyPresets), [storedQuickKeyPresets]);
  const customQuickKeys = useMemo(
    // A reset leaves an empty list behind: the defaults, with nothing to go back from.
    () => (quickKeyPresets?.length ? quickKeyPresetsToEntries(quickKeyPresets) : null),
    [quickKeyPresets],
  );

  const saveFavorites = (items: string[]) => {
    if (favoriteKey && currentFavoriteKey() === favoriteKey) writeLocalStorageValue(favoriteKey, JSON.stringify(items));
  };

  return {
    favoriteCommands,
    newFavorite,
    setNewFavorite,
    addFavorite: () => {
      const cmd = newFavorite.trim();
      if (!cmd || favoriteCommands.includes(cmd)) return;
      saveFavorites([...favoriteCommands, cmd]);
      setNewFavorite("");
    },
    removeFavorite: (cmd: string) => saveFavorites(favoriteCommands.filter((c) => c !== cmd)),
    commandHistory,
    clearCommandHistory,
    /** Only commands explicitly sent from the panel enter its history. Raw PTY input can be a password. */
    rememberCommand: (cmd: string) => {
      if (cmd.trim() && !cmd.startsWith(" ") && !SENSITIVE_COMMAND_PATTERN.test(cmd)) {
        setCommandHistory((prev) => [cmd, ...prev.filter((item) => item !== cmd)].slice(0, 50));
      }
    },
    customQuickKeys,
    addQuickKeyPreset: (preset: QuickKeyPreset) => {
      const current = quickKeyPresets ?? [];
      if (current.some((p) => p.label === preset.label)) return;
      writeLocalStorageValue(QUICK_KEY_PRESETS_KEY, serializeQuickKeyPresets([...current, preset]));
    },
    resetQuickKeyPresets: () => writeLocalStorageValue(QUICK_KEY_PRESETS_KEY, serializeQuickKeyPresets([])),
  };
}
