"use client";

import { usePathname } from "next/navigation";
import { type ReactNode, use, useMemo, useSyncExternalStore } from "react";
import { I18nContext, useI18n, useLocale } from "@/lib/i18n/use-locale";
import {
  browserT, catalogArea, loadedBrowserCatalog, loadBrowserCatalog, subscribeToWholeCatalog,
  type CatalogScope, type Locale,
} from "@/lib/i18n/browser-translations";

export function I18nProvider({ children, initialLocale = "zh", scope = "shell" }: { children: ReactNode; initialLocale?: Locale; scope?: CatalogScope }) {
  const { locale, setLocale } = useLocale(initialLocale, scope);
  const snapshot = () => loadedBrowserCatalog(locale);
  const whole = useSyncExternalStore(subscribeToWholeCatalog, snapshot, snapshot);
  const value = useMemo(() => ({
    locale,
    setLocale,
    t: (key: string, vars?: Record<string, string | number>) => browserT(key, locale, vars),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- repeat lookups when browserT fetched the whole dictionary
  }), [locale, setLocale, whole]);

  // Keep `use()` after every hook. React replays a provider that suspended here with the hooks of its first
  // pass; by then the catalog has loaded and `use()` is skipped, so a hook after it would run with nothing to
  // update on the first mount (React error #467) during hydration.
  if (!loadedBrowserCatalog(locale, scope)) {
    // Start both downloads on a cold visit. Only the page waits for its area.
    if (scope === "shell" && typeof window !== "undefined") {
      const area = catalogArea(window.location.pathname);
      if (area) void loadBrowserCatalog(locale, area).catch(() => undefined);
    }
    use(loadBrowserCatalog(locale, scope));
  }

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/** Inside a stable Suspense boundary, a navigation keeps the previous page until its successor can render. */
export function PageCatalog({ children }: { children: ReactNode }) {
  const { locale } = useI18n();
  const area = catalogArea(usePathname());
  if (area && !loadedBrowserCatalog(locale, area)) use(loadBrowserCatalog(locale, area));
  return children;
}
