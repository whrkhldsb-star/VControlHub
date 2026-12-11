import { documentLocale } from "./ambient-locale";
import { interpolate, type Locale } from "./core";

export type { Locale } from "./core";
type Catalog = Readonly<Record<string, string>>;
// Cache immutable resources by language. The selected locale belongs to a provider, never to this module.
const catalogs: Partial<Record<Locale, Catalog>> = {};
const pending: Partial<Record<Locale, Promise<Catalog>>> = {};
const loaders = { en: () => import("./catalogs/en.json"), zh: () => import("./catalogs/zh.json") };

export function loadBrowserCatalog(locale: Locale): Promise<Catalog> {
  return pending[locale] ??= loaders[locale]().then(({ default: catalog }) => catalogs[locale] = catalog)
    .catch(error => { delete pending[locale]; throw error; });
}

export function loadedBrowserCatalog(locale: Locale) { return catalogs[locale]; }

export function browserT(key: string, localeOrVars?: Locale | Record<string, string | number>, maybeVars?: Record<string, string | number>) {
  const locale = typeof localeOrVars === "string" ? localeOrVars : "zh";
  return interpolate(catalogs[locale]?.[key] || key, typeof localeOrVars === "object" ? localeOrVars : maybeVars);
}

export function pageLocale(): Locale { return documentLocale() ?? "zh"; }
