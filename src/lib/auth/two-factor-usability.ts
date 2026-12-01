/**
 * Whether an account's second factor can actually be passed on this instance.
 *
 * A TOTP seed and the v2 recovery-code fingerprints are sealed with the
 * ENCRYPTION_KEY of the instance that enrolled them (two-factor-secret,
 * two-factor-recovery). A configuration restore can bring them over from an
 * instance with another key: the account then still has 2FA "on", but no code
 * the user can type will ever verify — the authenticator path cannot open the
 * seed, and no recovery fingerprint can be read. For the last administrator
 * that is a lockout no one inside the console can undo.
 *
 * Legacy recovery codes (an HMAC under AUTH_SESSION_SECRET) cannot be checked
 * without the code itself, so they never count as proof here.
 */
import { decrypt, isEncrypted } from "@/lib/crypto/service";

/** Prefix of a portable recovery fingerprint (see createTwoFactorRecoveryCodes). */
const RECOVERY_V2_PREFIX = "v2:";

export type StoredSecondFactor = {
  twoFactorEnabled: boolean;
  twoFactorSecret: string | null;
  twoFactorRecoveryCodes: unknown;
};

/** The stored seed opens under the current key (a legacy plaintext seed always does). */
export function twoFactorSeedUsable(stored: string | null | undefined): boolean {
  if (!stored) return false;
  if (!isEncrypted(stored)) return true;
  try {
    return decrypt(stored).length > 0;
  } catch {
    return false;
  }
}

/** How many stored recovery fingerprints the current key can read. */
export function usableRecoveryCodeCount(stored: unknown): number {
  if (!Array.isArray(stored)) return 0;
  let usable = 0;
  for (const entry of stored) {
    if (typeof entry !== "string" || !entry.startsWith(RECOVERY_V2_PREFIX)) continue;
    try {
      if (decrypt(entry.slice(RECOVERY_V2_PREFIX.length))) usable += 1;
    } catch {
      // Sealed under another instance's key.
    }
  }
  return usable;
}

/**
 * True when the account can complete its sign-in's second step: no second
 * factor, a seed this instance can open, or at least one readable recovery code
 * (verify-login accepts either; see two-factor-challenge).
 */
export function canPassSecondFactor(user: StoredSecondFactor): boolean {
  if (!user.twoFactorEnabled) return true;
  // verify-login refuses an enabled factor without a stored seed outright.
  if (!user.twoFactorSecret) return false;
  return twoFactorSeedUsable(user.twoFactorSecret) || usableRecoveryCodeCount(user.twoFactorRecoveryCodes) > 0;
}
