/**
 * TOTP seed at-rest helpers.
 *
 * Seeds are AES-GCM sealed via ENCRYPTION_KEY (same stack as settings/SSH
 * credentials). A stored seed that is not sealed, or does not open with this
 * installation's key, is refused with a StoredSecretError instead of being
 * used as it is; the release step sealed the plaintext seeds of older releases.
 */
import { StoredSecretError, decrypt, encrypt } from "@/lib/crypto/service";
import { t } from "@/lib/i18n/service-translations";

/** Seal a freshly verified TOTP seed before persisting to User.twoFactorSecret. */
export function sealTwoFactorSecret(plaintext: string): string {
  return encrypt(plaintext);
}

/** Open a stored TOTP seed for verification. */
export function openTwoFactorSecret(stored: string): string {
  if (!stored) return stored;
  return decrypt(stored, (problem) => new StoredSecretError(problem, t("backend.auth.twoFactorSeedUnreadable")));
}
