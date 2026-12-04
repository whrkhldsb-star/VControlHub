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
import { generateSync } from "otplib";
import { decrypt } from "@/lib/crypto/service";
import { openTwoFactorSecret } from "./two-factor-secret";

/** Prefix of a portable recovery fingerprint (see createTwoFactorRecoveryCodes). */
const RECOVERY_V2_PREFIX = "v2:";

export type StoredSecondFactor = {
  twoFactorEnabled: boolean;
  twoFactorSecret: string | null;
  twoFactorRecoveryCodes: unknown;
};

/** Exercise the same Base32 decoder, key-length guardrails and TOTP algorithm as sign-in. */
export function twoFactorSeedUsable(stored: string | null | undefined): boolean {
  if (!stored) return false;
  try {
    generateSync({ secret: openTwoFactorSecret(stored) });
    return true;
  } catch {
    return false;
  }
}

/** A legacy HMAC is potentially usable at login, but cannot prove usability on a restored instance. */
export function usableRecoveryCodeCount(stored: unknown, { includeLegacy = false } = {}): number {
  if (!Array.isArray(stored)) return 0;
  let usable = 0;
  for (const entry of stored) {
    if (typeof entry !== "string") continue;
    const sealed = entry.startsWith(RECOVERY_V2_PREFIX);
    if (!sealed && !includeLegacy) continue;
    try {
      const digest = sealed ? decrypt(entry.slice(RECOVERY_V2_PREFIX.length)) : entry;
      if (digest.length === 43 && Buffer.from(digest, "base64url").toString("base64url") === digest) usable += 1;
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
