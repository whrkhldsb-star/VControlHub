import { zh as quickServicesZh, en as quickServicesEn } from "@/lib/i18n/dictionaries/quick-services";
import { SERVICE_CATALOG } from "@/lib/quick-service/catalog";

type CatalogEntry = { slug: string; name: string; description?: string | null; category?: string | null; image?: string | null };

/**
 * The word the quick services page finds a built-in app by in either language. The page shows the app under
 * its translated name ("Halo 博客") and filters on that name, the description, the category and the image, so
 * the English catalog name ("Halo Blog") found nothing on the Chinese page. The slug is usually part of the name
 * or the image; when it is not, the name or its first word is.
 */
function catalogSearchTerm(item: CatalogEntry): string {
  const shown = [quickServicesZh, quickServicesEn].map((dictionary) => [
    dictionary[`qsCatalog.${item.slug}.name`] ?? item.name,
    dictionary[`qsCatalog.${item.slug}.description`] ?? item.description,
    item.category,
    item.image,
  ].map((value) => String(value ?? "").toLowerCase()));
  const candidates = [item.slug, item.name, item.name.split(/\s+/)[0] ?? item.name];
  return candidates.find((term) => shown.every((fields) => fields.some((field) => field.includes(term.toLowerCase())))) ?? item.name;
}

/** Worked out once, on the first search that finds a built-in app (not when the route module loads). */
let catalogTerms: Map<string, string> | null = null;
function catalogTerm(slug: string): string | undefined {
  catalogTerms ??= new Map((SERVICE_CATALOG as CatalogEntry[]).map((item) => [item.slug, catalogSearchTerm(item)]));
  return catalogTerms.get(slug);
}

/**
 * The quick services page filtered to one app, on the tab that lists it (`tab`, `q` and `server` are the page's
 * own address state). A hit used to open the store's first page whatever it was.
 */
export function quickServiceSearchHref(input: { tab: "store" | "community" | "installed"; slug: string; name: string; serverId?: string | null }): string {
  const params = new URLSearchParams();
  if (input.tab !== "store") params.set("tab", input.tab);
  params.set("q", catalogTerm(input.slug) ?? input.name);
  if (input.serverId) params.set("server", input.serverId);
  return `/quick-services?${params.toString()}`;
}
