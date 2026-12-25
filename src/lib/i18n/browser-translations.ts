import { documentLocale } from "./ambient-locale";
import { areaLoaders } from "./catalogs/areas";
import { interpolate, type Locale } from "./core";

export type { Locale } from "./core";
type Catalog = Readonly<Record<string, string>>;
export type CatalogScope = "shell" | "public";
type Area = keyof typeof areaLoaders;
type Part = CatalogScope | Area | "whole";
const loaders: Record<Part, Record<Locale, () => Promise<{ default: Catalog }>>> = {
  whole: { en: () => import("./catalogs/en.json"), zh: () => import("./catalogs/zh.json") },
  public: { en: () => import("./catalogs/public.en.json"), zh: () => import("./catalogs/public.zh.json") },
  shell: { en: () => import("./catalogs/shell.en.json"), zh: () => import("./catalogs/shell.zh.json") },
  ...areaLoaders,
};

// Immutable resources can be shared by concurrent renders. The active area and language belong to the router and provider.
const catalogs: Record<Locale, Partial<Record<Part, Catalog>>> = { en: {}, zh: {} };
const pending: Record<Locale, Partial<Record<Part, Promise<Catalog>>>> = { en: {}, zh: {} };
const byGroup: Record<Locale, Map<string, Catalog>> = { en: new Map(), zh: new Map() };
const listeners = new Set<() => void>();

export function subscribeToWholeCatalog(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function catalogArea(pathname: string): Area | undefined {
  const area = pathname.split("/")[1] || "dashboard";
  return Object.hasOwn(areaLoaders, area) ? area as Area : undefined;
}

export function loadBrowserCatalog(locale: Locale, part: Part = "whole"): Promise<Catalog> {
  return pending[locale][part] ??= loaders[part][locale]().then(({ default: catalog }) => {
    catalogs[locale][part] = catalog;
    if (part === "whole") {
      for (const listener of listeners) listener();
    } else {
      for (const key of Object.keys(catalog)) byGroup[locale].set(key.slice(0, key.indexOf(".")), catalog);
    }
    return catalog;
  }).catch(error => { delete pending[locale][part]; throw error; });
}

export function loadedBrowserCatalog(locale: Locale, part: Part = "whole") {
  return catalogs[locale].whole ?? catalogs[locale][part];
}

export function browserT(key: string, localeOrVars?: Locale | Record<string, string | number>, maybeVars?: Record<string, string | number>) {
  const locale = typeof localeOrVars === "string" ? localeOrVars : "zh";
  const catalog = catalogs[locale].whole ?? byGroup[locale].get(key.slice(0, key.indexOf(".")));
  // A group is always complete. An unknown code within it must reach knownLabel as-is for its caller's own wording.
  if (catalog) return interpolate(catalog[key] || key, typeof localeOrVars === "object" ? localeOrVars : maybeVars);
  const loading = byGroup[locale].get("common")?.["common.loading"];
  if (typeof window === "undefined") return loading ?? key;
  void loadBrowserCatalog(locale).catch(() => undefined);
  return loading ?? "…";
}

export function pageLocale(): Locale { return documentLocale() ?? "zh"; }
