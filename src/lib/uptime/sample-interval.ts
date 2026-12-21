/**
 * The sampler's default cadence (the default of `monitoring.healthSampleIntervalMinutes`). Readers use it only where
 * nothing stored states a cadence: no sample in reach, or a status board row whose report interval was out of range.
 */
export const HEALTH_SAMPLE_INTERVAL_MINUTES = 5;
