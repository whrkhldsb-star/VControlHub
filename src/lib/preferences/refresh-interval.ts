import { activePreferencesStorageKey } from "./cache-scope";
import { DEFAULT_REFRESH_INTERVAL_SECONDS, normalizeRefreshIntervalSeconds } from "@/lib/settings/preference-intervals";

export { DEFAULT_REFRESH_INTERVAL_SECONDS, normalizeRefreshIntervalSeconds };
export { MIN_REFRESH_INTERVAL_SECONDS, MAX_REFRESH_INTERVAL_SECONDS } from "@/lib/settings/preference-intervals";

/** The intervals the preferences offer; each is named by `preferencesPage.interval.<seconds>`. */
export const REFRESH_INTERVAL_OPTIONS: ReadonlyArray<{ value: number }> = [
	{ value: 0 },
	{ value: 5 },
	{ value: 15 },
	{ value: 30 },
	{ value: 60 },
	{ value: 300 },
];

export { PREFERENCES_KEY as REFRESH_PREFERENCES_STORAGE_KEY } from "./cache-scope";

export type RefreshPreferences = {
	autoRefreshInterval?: unknown;
};

/**
 * An interval in the page's language, as the preferences name it ("30 秒", "5 minutes", "关闭"). It was English
 * whatever the language ("自动刷新中（5 minutes）"); an interval the preferences do not offer reads "{n} 秒".
 */
export function getRefreshIntervalLabel(seconds: number, t: (key: string, vars?: Record<string, string | number>) => string): string {
	const normalized = normalizeRefreshIntervalSeconds(seconds, seconds);
	const key = `preferencesPage.interval.${normalized}`;
	const label = t(key);
	return label === key ? t("preferencesPage.interval.seconds", { count: normalized }) : label;
}

export function getRefreshIntervalFromStorage(storage: Pick<Storage, "getItem"> | null | undefined, fallback = DEFAULT_REFRESH_INTERVAL_SECONDS): number {
	if (!storage) return fallback;
	try {
		const key = activePreferencesStorageKey(storage);
		const raw = key && storage.getItem(key);
		if (!raw) return fallback;
		const prefs = JSON.parse(raw) as RefreshPreferences;
		return normalizeRefreshIntervalSeconds(prefs.autoRefreshInterval, fallback);
	} catch {
		return fallback;
	}
}
