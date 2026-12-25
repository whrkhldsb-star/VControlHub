"use client";

/** Whether and how often the cards probe their servers by themselves. Set on /preferences, read here; each card asks for itself. */
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { readUserPreferencesCache, USER_PREFERENCES_CHANGED_EVENT, writeUserPreferencesCache } from "@/lib/preferences/browser-cache";
import { preferencesStorageKey } from "@/lib/preferences/cache-scope";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { DEFAULT_AUTO_PROBE_INTERVAL_SEC, normalizeAutoProbeIntervalSec } from "@/lib/settings/preference-intervals";
import type { UserPreferences } from "@/lib/settings/user-preferences";

type AutoProbeSettings = {
  enabled: boolean;
  intervalSec: number;
  /** The same for the remote desktop's port of a Windows server. */
  rdpEnabled: boolean;
  /** The account's own settings have been read: until then nothing is probed. */
  hydrated: boolean;
};

/** Outside the provider, and before the account's settings are known. */
const NOT_YET: AutoProbeSettings = { enabled: false, intervalSec: DEFAULT_AUTO_PROBE_INTERVAL_SEC, rdpEnabled: false, hydrated: false };
const AutoProbeContext = createContext(NOT_YET);

export function AutoProbeProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState(NOT_YET);

  const changed = useRef(false);

  function apply(preferences: UserPreferences | null) {
    setSettings({
      enabled: preferences?.autoProbeEnabled ?? false,
      rdpEnabled: preferences?.rdpAutoProbe ?? false,
      intervalSec: normalizeAutoProbeIntervalSec(preferences?.autoProbeIntervalSec, DEFAULT_AUTO_PROBE_INTERVAL_SEC),
      hydrated: true,
    });
  }

  useEffect(() => {
    const onChange = (event: Event) => {
      if (event instanceof StorageEvent && event.key !== preferencesStorageKey() && event.key !== null) return;
      changed.current = true;
      apply(readUserPreferencesCache());
    };
    window.addEventListener(USER_PREFERENCES_CHANGED_EVENT, onChange);
    window.addEventListener("storage", onChange);
    return () => {
      window.removeEventListener(USER_PREFERENCES_CHANGED_EVENT, onChange);
      window.removeEventListener("storage", onChange);
    };
  }, []);

  useApiResource({
    key: "/api/preferences",
    fetcher: (signal) => api.get<Partial<UserPreferences>>("/api/preferences", { signal }),
    onSuccess: (data) => {
      if (!changed.current) apply(writeUserPreferencesCache(data, { notify: false }));
    },
    onError: () => {
      if (!changed.current) apply(readUserPreferencesCache());
    },
  });

  return <AutoProbeContext.Provider value={settings}>{children}</AutoProbeContext.Provider>;
}

export function useAutoProbeSettings(): AutoProbeSettings {
  return useContext(AutoProbeContext);
}
