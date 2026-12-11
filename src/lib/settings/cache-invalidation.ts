import type { SettingKey } from "./schema";

// A Next.js route and the command caches can live in separate server bundles.
// Each loaded cache registers its own synchronous, process-local invalidator.
type Invalidators = Map<() => void, readonly string[]>;
const server = globalThis as typeof globalThis & { __vcontrolhubSettingInvalidators?: Invalidators };
const invalidators: Invalidators = server.__vcontrolhubSettingInvalidators ??= new Map();

export function registerSettingCacheInvalidator(keys: readonly SettingKey[], invalidate: () => void): void {
  invalidators.set(invalidate, keys);
}

/** Run each affected invalidator once per committed batch, without passing setting values to subscribers. */
export function invalidateSettingCaches(entries: readonly { key: string }[]): void {
  for (const [invalidate, keys] of invalidators) {
    if (entries.some(({ key }) => keys.includes(key))) invalidate();
  }
}
