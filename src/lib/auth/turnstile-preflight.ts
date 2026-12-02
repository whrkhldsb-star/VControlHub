/**
 * The Turnstile secret preflight shared by the settings page and the system
 * configuration import (preview and execution).
 *
 * A secret Cloudflare explicitly rejects ("invalid-input-secret") refuses every
 * password login, the administrator's included, the moment Turnstile is on, so
 * it is refused before it is stored. Any other answer — Cloudflare out of reach
 * included — lets the value through: an outage must not block saving settings.
 */
import { checkTurnstileSecret, type TurnstileConfig } from "./turnstile";

export const TURNSTILE_SITE_KEY_SETTING = "security.turnstileSiteKey";
export const TURNSTILE_SECRET_KEY_SETTING = "security.turnstileSecretKey";

/** Whether Cloudflare explicitly says it does not know this (non-empty) secret. */
export async function isTurnstileSecretRejected(secret: string | null | undefined): Promise<boolean> {
  const value = secret?.trim();
  if (!value) return false;
  return (await checkTurnstileSecret(value)) === "invalid-secret";
}

/**
 * Whether these keys would switch the login check on with a secret Cloudflare
 * rejects. Turnstile is only on with both keys set and TURNSTILE_DISABLED off
 * (see getTurnstileConfig); otherwise the secret is inert and not asked about.
 */
export async function turnstileConfigRejected(next: TurnstileConfig): Promise<boolean> {
  if (process.env.TURNSTILE_DISABLED === "true") return false;
  if (!next.siteKey.trim() || !next.secretKey.trim()) return false;
  return isTurnstileSecretRejected(next.secretKey);
}
