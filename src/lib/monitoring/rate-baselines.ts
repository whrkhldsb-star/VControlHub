const BASELINE_TTL_MS = 60 * 60_000;
const MAX_BASELINES = 20_000;

/**
 * The reporting clock determines the gap for one host. The local clock retires
 * disappeared hosts independently, so a skewed Agent cannot flush the fleet.
 * Each reader or writer owns its own cache and starts cold after a restart.
 */
export function createRateBaselines<T>() {
  const samples = new Map<string, { at: number; stored: number; value: T }>();
  let nextSweep = 0;

  return {
    get(key: string, at: number) {
      const now = Date.now();
      if (now >= nextSweep) {
        for (const [id, sample] of samples) {
          if (now - sample.stored > BASELINE_TTL_MS) samples.delete(id);
        }
        nextSweep = now + 60_000;
      }
      const previous = samples.get(key);
      if (!previous || at - previous.at > BASELINE_TTL_MS || now - previous.stored > BASELINE_TTL_MS) return;
      return previous.value;
    },
    set(key: string, at: number, value: T) {
      const now = Date.now();
      const previous = samples.get(key);
      // A concurrent older write may commit last. Replays must not refresh the expiry either.
      if (previous && at <= previous.at && now - previous.stored <= BASELINE_TTL_MS) return;
      samples.delete(key);
      if (samples.size >= MAX_BASELINES) samples.delete(samples.keys().next().value!);
      samples.set(key, { at, stored: now, value });
    },
    clear() {
      samples.clear();
      nextSweep = 0;
    },
  };
}
