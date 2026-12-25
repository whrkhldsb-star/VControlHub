/**
 * React hook for i18n — locale switching with localStorage + cookie persistence.
 */
"use client";

import { useEffect, useState, useCallback, createContext, useContext, useRef } from "react";
import { catalogArea, loadBrowserCatalog, loadedBrowserCatalog, type CatalogScope } from "./browser-translations";
import { toHtmlLang } from "./locale-format";
import { interpolate, isLocale, LOCALE_COOKIE_NAME, type Locale, type TFn } from "./core";

const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => Promise<boolean> | void;
  t: TFn;
}

const I18nContext = createContext<I18nContextValue>({
  locale: "zh",
  setLocale: () => {},
  // Without a provider (a component rendered on its own): the key itself, placeholders filled in.
  t: (key, vars) => interpolate(key, vars),
});

export function useI18n() {
  return useContext(I18nContext);
}

export { I18nContext };

function applyLocale(locale: Locale) {
  document.documentElement.lang = toHtmlLang(locale);
  document.documentElement.dataset.locale = locale;
}

function persistLocale(locale: Locale) {
  try {
    window.localStorage.setItem(LOCALE_COOKIE_NAME, locale);
  } catch {
    // Ignore storage failures.
  }
  // `secure` on https like the theme and sidebar cookies.
  document.cookie = `${LOCALE_COOKIE_NAME}=${locale}; path=/; max-age=${COOKIE_MAX_AGE}; samesite=lax${window.location.protocol === "https:" ? "; secure" : ""}`;
}

/**
 * Internal hook — used only by I18nProvider.
 * Components should use useI18n() instead.
 */
export function useLocale(initialLocale: Locale = "zh", scope: CatalogScope = "shell") {
  const [locale, setLocaleState] = useState<Locale>(initialLocale);
  const generation = useRef(0);
  const cancelSwitch = useCallback(() => { ++generation.current; }, []);
  const setLocale = useCallback(async (nextLocale: Locale) => {
    const intent = ++generation.current;
    const currentArea = () => scope === "shell" ? catalogArea(window.location.pathname) : undefined;
    try {
      // A navigation can finish while the other language is on its way.
      let area: ReturnType<typeof catalogArea>;
      do {
        area = currentArea();
        const parts = area ? [scope, area] : [scope];
        const missing = parts.filter(part => !loadedBrowserCatalog(nextLocale, part));
        await Promise.all(missing.map(part => loadBrowserCatalog(nextLocale, part)));
        if (intent !== generation.current) return false;
      } while (area !== currentArea());
    } catch { return false; } // Keep the current language/cookie on an offline or failed switch.
    setLocaleState(nextLocale);
    applyLocale(nextLocale);
    persistLocale(nextLocale);
    return true;
  }, [scope]);

  useEffect(() => {
    let nextLocale: Locale = initialLocale;
    try {
      const saved = window.localStorage.getItem(LOCALE_COOKIE_NAME);
      if (isLocale(saved)) {
        nextLocale = saved;
      }
    } catch {
      // Keep initial locale from the server/cookie.
    }
    // The server rendered `initialLocale` from the cookie (or from its default when the cookie is gone: it
    // lasts a year, and cookies get cleared while localStorage stays). The page then followed the stored
    // language while the server went on rendering, and wording its API answers, in the other one. Writing
    // the cookie again brings the server back to the language the person chose from the next request on.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the stored language is known in the browser only
    if (nextLocale === initialLocale) { setLocaleState(initialLocale); applyLocale(initialLocale); }
    else void setLocale(nextLocale).catch(() => {});
    return cancelSwitch;
  }, [initialLocale, setLocale, cancelSwitch]);

  useEffect(() => {
    applyLocale(locale);
  }, [locale]);

  return { locale, setLocale };
}
