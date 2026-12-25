import { isPlatformLogoUrl, SETTING_DEFAULTS } from "./schema";
import { hiddenNavigationPages } from "./navigation";
import { prisma } from "@/lib/db";

export type PlatformLocaleDefault = "zh" | "en";
export type PlatformThemeDefault = "dark" | "light";
export type PlatformDefaults = {
  locale: PlatformLocaleDefault;
  theme: PlatformThemeDefault;
  name?: string;
  logo?: string;
  hiddenPages?: readonly string[];
};

const FALLBACK: PlatformDefaults = { locale: "zh", theme: "dark" };
const TTL_MS = 15_000;
// The locale reader installed at startup and the route saving settings can
// live in different Next bundles. Both need the same cache and generation.
type DefaultsCache = { generation: number; cached?: { value: PlatformDefaults; loadedAt: number } };
const server = globalThis as typeof globalThis & { __vcontrolhubPlatformDefaults?: DefaultsCache };
const cache: DefaultsCache = server.__vcontrolhubPlatformDefaults ??= { generation: 0 };

/**
 * Locale and theme for a visitor who has not chosen one yet (login page, first
 * visit). Read once per process every 15 s: the root layout runs on every
 * request. Never throws: without a database the built-in defaults apply.
 */
export async function getPlatformDefaults(): Promise<PlatformDefaults> {
  if (cache.cached && Date.now() - cache.cached.loadedAt < TTL_MS) return cache.cached.value;
  const started = cache.generation;
  let value = FALLBACK;
  try {
    const rows = await prisma.setting.findMany({
      where: { key: { in: ["platform.defaultLocale", "platform.defaultTheme", "platform.name", "platform.logo", "navigation.hiddenPages"] } },
      select: { key: true, value: true },
    });
    const map = new Map(rows.map((row) => [row.key, row.value]));
    const locale = map.get("platform.defaultLocale");
    const theme = map.get("platform.defaultTheme");
    const name = map.get("platform.name")?.trim();
    const logo = map.get("platform.logo")?.trim();
    const hiddenPages = hiddenNavigationPages(map.get("navigation.hiddenPages") ?? "");
    value = {
      ...(hiddenPages.length ? { hiddenPages } : {}),
      ...(name ? { name } : {}),
      ...(logo && isPlatformLogoUrl(logo) ? { logo } : {}),
      locale: locale === "en" ? "en" : "zh",
      theme: theme === "light" ? "light" : "dark",
    };
  } catch {
    value = FALLBACK;
  }
  // Never let a read that began before a save repopulate the invalidated cache.
  if (started === cache.generation) cache.cached = { value, loadedAt: Date.now() };
  return value;
}

/** What the owner calls this installation. */
export async function getPlatformName(): Promise<string> {
  return (await getPlatformDefaults()).name ?? SETTING_DEFAULTS["platform.name"];
}

export function invalidatePlatformDefaults() {
  cache.generation += 1;
  cache.cached = undefined;
}
