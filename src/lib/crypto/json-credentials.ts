/**
 * JSON-credential envelope helpers, shared by ITSM and cloud billing.
 *
 * The shape shared by every "credentialsEnc" column: the credentials object is
 * JSON-stringified and passed through encrypt()/decrypt() from ./service.
 * Kept in a module of its own (rather than ./service) so tests that mock
 * "@/lib/crypto/service" with their own encrypt/decrypt keep working — this
 * module resolves the base functions through the mock.
 *
 * Verification error surfaces stay caller-specific — each caller passes its
 * own translated "stored credentials are corrupt" message so the API response
 * keeps the right user-facing copy.
 */
import { ValidationError } from "@/lib/errors";

import { decrypt, encrypt } from "./service";

/** Encrypt a credentials object to its at-rest string form. */
export function encryptJsonCredentials<T>(creds: T | null | undefined): string {
  return encrypt(JSON.stringify(creds ?? {}));
}

/**
 * Decrypt a stored credentials string back to an object. Throws
 * ValidationError(`corruptMessage`) when the value is not sealed (plain JSON of
 * an older release included), does not open, or is not a JSON object.
 */
export function decryptJsonCredentials<T>(enc: string, corruptMessage: string): T {
  const plain = decrypt(enc, () => new ValidationError(corruptMessage));
  try {
    const parsed = JSON.parse(plain) as T;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // Malformed JSON and non-object values share the caller's error.
  }
  throw new ValidationError(corruptMessage);
}
