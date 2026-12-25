"use client";

import { type ReactNode, use, useMemo, useState } from "react";
import { I18nContext, useLocale } from "@/lib/i18n/use-locale";
import {
  browserT, loadedBrowserCatalog, loadBrowserCatalog,
  type CatalogScope, type Locale,
} from "@/lib/i18n/browser-translations";

/** `scope`: a page without a sign-in starts with the small part of the dictionary such pages use. */
export function I18nProvider({ children, initialLocale = "zh", scope = "whole" }: { children: ReactNode; initialLocale?: Locale; scope?: CatalogScope }) {
  const { locale, setLocale } = useLocale(initialLocale, scope);
  // Counts the whole dictionaries fetched below: with each, every entry is said anew.
  const [fetched, setFetched] = useState(0);

  const value = useMemo(() => ({
    locale,
    setLocale,
    t: (key: string, vars?: Record<string, string | number>) => {
      const known = loadedBrowserCatalog(locale, scope);
      if (scope === "public" && known && !loadedBrowserCatalog(locale) && !Object.hasOwn(known, key)) {
        loadBrowserCatalog(locale).then(() => setFetched((count) => count + 1), () => undefined);
      }
      return browserT(key, locale, vars);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the entries come from a module; `fetched` says that it has more of them
  }), [locale, setLocale, scope, fetched]);

  // Keep `use()` after every hook. React replays a provider that suspended here with the hooks of its first
  // pass; by then the catalog has loaded and `use()` is skipped, so a hook after it would run with nothing to
  // update on the first mount (React error #467) during hydration.
  if (!loadedBrowserCatalog(locale, scope)) use(loadBrowserCatalog(locale, scope));

  return (
    <I18nContext.Provider value={value}>
      {children}
    </I18nContext.Provider>
  );
}
