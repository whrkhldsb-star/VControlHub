export const DEFAULT_REFRESH_INTERVAL_SECONDS = 30;
export const MIN_REFRESH_INTERVAL_SECONDS = 5;
export const MAX_REFRESH_INTERVAL_SECONDS = 300;

export function normalizeRefreshIntervalSeconds(value: unknown, fallback = DEFAULT_REFRESH_INTERVAL_SECONDS): number {
	const parsed = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	const seconds = Math.trunc(parsed);
	if (seconds <= 0) return 0;
	return Math.min(MAX_REFRESH_INTERVAL_SECONDS, Math.max(MIN_REFRESH_INTERVAL_SECONDS, seconds));
}

/** The intervals the preferences offer; each is named by `preferencesPage.interval.<seconds>`. */
export const AUTO_PROBE_INTERVAL_OPTIONS: ReadonlyArray<{ value: number }> = [
	{ value: 10 },
	{ value: 30 },
	{ value: 60 },
	{ value: 120 },
	{ value: 300 },
];

export const DEFAULT_AUTO_PROBE_INTERVAL_SEC = 60;
export const MIN_AUTO_PROBE_INTERVAL_SEC = 10;
export const MAX_AUTO_PROBE_INTERVAL_SEC = 300;

export const AUTO_PROBE_ALLOWED_INTERVALS = AUTO_PROBE_INTERVAL_OPTIONS.map((opt) => opt.value);

export function normalizeAutoProbeIntervalSec(value: unknown, fallback = DEFAULT_AUTO_PROBE_INTERVAL_SEC): number {
	const parsed = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	const seconds = Math.trunc(parsed);
	if (seconds <= 0) return fallback;
	const allowed = AUTO_PROBE_ALLOWED_INTERVALS as readonly number[];
	return allowed.includes(seconds) ? seconds : fallback;
}
