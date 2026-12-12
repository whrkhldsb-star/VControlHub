/**
 * The Turnstile secret preflight shared by the settings page and the system
 * configuration import (preview and execution).
 *
 * A secret Cloudflare explicitly rejects ("invalid-input-secret") refuses every
 * password login, the administrator's included, the moment Turnstile is on, so
 * it is refused before it is stored. Any other answer — Cloudflare out of reach
 * included — lets the value through: an outage must not block saving settings.
 */
import { checkTurnstileSecret, type TurnstileConfig } from "./turnstile-client";

export const TURNSTILE_SITE_KEY_SETTING = "security.turnstileSiteKey";
export const TURNSTILE_SECRET_KEY_SETTING = "security.turnstileSecretKey";

/** Whether Cloudflare explicitly says it does not know this (non-empty) secret. */
export async function isTurnstileSecretRejected(secret: string | null | undefined): Promise<boolean> {
  const value = secret?.trim();
  if (!value) return false;
  return (await checkTurnstileSecret(value)) === "invalid-secret";
}

/**
 * Validate a staged secret as well as an active one. An operator may add the
 * site key (or remove the emergency environment override) much later.
 */
export async function turnstileConfigRejected(next: TurnstileConfig): Promise<boolean> {
  return isTurnstileSecretRejected(next.secretKey);
}

/** Return the secret that must be checked for these writes; clearing either
 * key to deactivate the feature must never depend on the old secret. */
export function turnstileSecretForWrite(writes: ReadonlyMap<string, string>, currentSecret: () => string): string | null {
  if (writes.has(TURNSTILE_SECRET_KEY_SETTING)) return writes.get(TURNSTILE_SECRET_KEY_SETTING)!.trim() || null;
  return writes.get(TURNSTILE_SITE_KEY_SETTING)?.trim() ? currentSecret().trim() || null : null;
}
