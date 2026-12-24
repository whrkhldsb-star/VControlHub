import { documentLocale } from "./ambient-locale";
import { interpolate, type Locale } from "./core";

export type { Locale } from "./core";
type Catalog = Readonly<Record<string, string>>;
/** The whole dictionary, or the part a page without a sign-in needs (`public-groups.ts`). */
export type CatalogScope = "whole" | "public";
// Cache immutable resources by language. The selected locale belongs to a provider, never to this module.
const catalogs: Record<CatalogScope, Partial<Record<Locale, Catalog>>> = { whole: {}, public: {} };
const pending: Record<CatalogScope, Partial<Record<Locale, Promise<Catalog>>>> = { whole: {}, public: {} };
const loaders: Record<CatalogScope, Record<Locale, () => Promise<{ default: Catalog }>>> = {
  whole: { en: () => import("./catalogs/en.json"), zh: () => import("./catalogs/zh.json") },
  public: { en: () => import("./catalogs/public.en.json"), zh: () => import("./catalogs/public.zh.json") },
};

export function loadBrowserCatalog(locale: Locale, scope: CatalogScope = "whole"): Promise<Catalog> {
  return pending[scope][locale] ??= loaders[scope][locale]().then(({ default: catalog }) => catalogs[scope][locale] = catalog)
    .catch(error => { delete pending[scope][locale]; throw error; });
}

/** What there is to show a page of this scope in: the whole dictionary serves every page. */
export function loadedBrowserCatalog(locale: Locale, scope: CatalogScope = "whole") {
  return catalogs.whole[locale] ?? (scope === "public" ? catalogs.public[locale] : undefined);
}

export function browserT(key: string, localeOrVars?: Locale | Record<string, string | number>, maybeVars?: Record<string, string | number>) {
  const locale = typeof localeOrVars === "string" ? localeOrVars : "zh";
  return interpolate(catalogs.whole[locale]?.[key] || catalogs.public[locale]?.[key] || key, typeof localeOrVars === "object" ? localeOrVars : maybeVars);
}

export function pageLocale(): Locale { return documentLocale() ?? "zh"; }
