/**
 * The sampler's default cadence (the default of `monitoring.healthSampleIntervalMinutes`). Readers use it only where
 * nothing stored states a cadence: no sample in reach, or a status board row whose report interval was out of range.
 */
export const HEALTH_SAMPLE_INTERVAL_MINUTES = 5;

/** A sample or a reachability verdict stays current for this many report intervals. */
const FRESHNESS_INTERVALS = 3;
/** Lower bound of that window, so a 60 s Agent tolerates jitter. */
const MIN_FRESHNESS_MS = 180_000;

/**
 * How long a sample or verdict stays current. Every writer stores its report interval with it; one it could not store
 * (an out-of-range value is kept as null) counts as the sampler's default cadence.
 */
export function freshnessWindowMs(intervalSeconds: number | null | undefined): number {
  const interval = intervalSeconds && intervalSeconds > 0 ? intervalSeconds : HEALTH_SAMPLE_INTERVAL_MINUTES * 60;
  return Math.max(MIN_FRESHNESS_MS, interval * FRESHNESS_INTERVALS * 1000);
}
