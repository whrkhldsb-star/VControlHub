// Bcrypt runs on the libuv pool. Versioned SHA-256 prehashing preserves the
// complete UTF-8 password without bcrypt's 72-byte truncation. Base64 is
// NUL-free and below that limit.
import { createHash } from "node:crypto";
import bcrypt from "bcrypt";

const SALT_ROUNDS = 12;
const PREFIX = "vch-bcrypt-sha256-v1:";
const prehash = (password: string) => createHash("sha256").update("vcontrolhub:password:v1\0").update(password, "utf8").digest("base64");

// Native bcrypt supports 2a and 2b. The salt and checksum have 4 and 2
// unused bits respectively: noncanonical trailing characters never compare
// equal. Validate the encoded cost without performing an expensive comparison.
const BCRYPT_HASH = /^\$2[ab]\$(?:0[4-9]|[12]\d|3[01])\$[./A-Za-z0-9]{21}[.Oeu][./A-Za-z0-9]{30}[.CGKOSWaeimquy26]$/;

export function isVerifiablePasswordHash(value: string): boolean {
  const hash = value.startsWith(PREFIX) ? value.slice(PREFIX.length) : value;
  return hash.length === 60 && BCRYPT_HASH.test(hash);
}

export async function hashPassword(password: string): Promise<string> {
  return PREFIX + await bcrypt.hash(prehash(password), SALT_ROUNDS);
}

export async function verifyPassword(password: string, passwordHash: string): Promise<boolean> {
  if (!isVerifiablePasswordHash(passwordHash)) return false;
  if (passwordHash.startsWith(PREFIX)) {
    return bcrypt.compare(prehash(password), passwordHash.slice(PREFIX.length));
  }
  // compat(remove by 2027-06-30): bare $2a/$2b hashes, stored before the prehash (2026-10-31), verify unchanged until
  // a sign-in rewrites them (an account with a second factor keeps one until its next password change).
  return bcrypt.compare(password, passwordHash);
}
