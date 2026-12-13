"use client";

import { type ReactNode, use, useMemo } from "react";
import { I18nContext, useLocale } from "@/lib/i18n/use-locale";
import {
	browserT, loadedBrowserCatalog, loadBrowserCatalog,
	type Locale,
} from "@/lib/i18n/browser-translations";

export function I18nProvider({ children, initialLocale = "zh" }: { children: ReactNode; initialLocale?: Locale }) {
	const { locale, setLocale } = useLocale(initialLocale);

	const value = useMemo(() => ({
		locale,
		setLocale,
		t: (key: string, vars?: Record<string, string | number>) => browserT(key, locale, vars),
	}), [locale, setLocale]);

	// Keep `use()` after every hook. React replays a provider that suspended here with the hooks of its first
	// pass; by then the catalog has loaded and `use()` is skipped, so a hook after it would run with nothing to
	// update on the first mount (React error #467) during hydration.
	if (!loadedBrowserCatalog(locale)) use(loadBrowserCatalog(locale));

	return (
		<I18nContext.Provider value={value}>
			{children}
		</I18nContext.Provider>
	);
}
