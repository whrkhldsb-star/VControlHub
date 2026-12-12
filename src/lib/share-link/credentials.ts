import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

/** Async scrypt: runs on the libuv pool instead of blocking the event loop (~90 ms per call). */
const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

export function hashShareToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export async function hashSharePassword(password: string) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 64);
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`;
}

export async function verifySharePassword(password: string, stored: string) {
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[1]!, "hex");
  const expected = Buffer.from(parts[2]!, "hex");
  if (salt.length === 0 || expected.length === 0) return false;
  const computed = await scryptAsync(password, salt, expected.length);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

/**
 * The row carries credential material (tokenHash locates the public token's
 * storage; passwordHash is an offline-dictionary-attack target). Strip both
 * from anything a caller might serialize — the plaintext token in the return
 * value is the only credential the creator needs.
 */
export function withoutShareSecrets<Row extends { tokenHash: string; passwordHash: string | null }>(share: Row) {
  const { tokenHash: _tokenHash, passwordHash: _passwordHash, ...safeShare } = share;
  return safeShare;
}
