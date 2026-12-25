import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "crypto";
import { createLogger } from "@/lib/logging";
import { config } from "@/lib/config/env";
import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";

const logger = createLogger("crypto");

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;
/** Per-ciphertext random salt length (bytes). Embedded in the envelope. */
const SALT_LENGTH = 16;

function getPassphrase(): string {
  // 优先走 config 模块（生产强制 ENCRYPTION_KEY 必填）；开发环境兜底生成。
  if (config.isProduction) {
    return config.crypto.encryptionKey; // 缺失会 throw "Missing required env var: ENCRYPTION_KEY"
  }
  const existing = config.crypto.encryptionKeyOptional;
  if (existing) return existing;
  // Auto-generate for development
  const generated = randomBytes(32).toString("hex");
  process.env.ENCRYPTION_KEY = generated;
  logger.warn("ENCRYPTION_KEY not set, auto-generated for development. Set it in .env for persistence.");
  return generated;
}

// A sweep larger than the LRU can miss on every pass, blocking the event loop for ~90 ms per scrypt.
// 4,096 entries take well under 2 MB, including fresh seals which are often opened next.
const DERIVED_KEY_CACHE_MAX = 4_096;
const derivedKeyCache = new Map<string, Buffer>();

function derivedKeyCacheKey(passphrase: string, salt: Buffer | string): string {
  // Hash the passphrase so the raw secret is not retained as a Map key.
  const passphraseDigest = createHash("sha256").update(passphrase).digest("base64");
  const saltDigest = typeof salt === "string" ? salt : salt.toString("base64");
  return `${passphraseDigest}:${saltDigest}`;
}

function deriveKey(passphrase: string, salt: Buffer | string): Buffer {
  const cacheKey = derivedKeyCacheKey(passphrase, salt);
  const cached = derivedKeyCache.get(cacheKey);
  if (cached) {
    // Re-insert to mark the entry as most-recently used.
    derivedKeyCache.delete(cacheKey);
    derivedKeyCache.set(cacheKey, cached);
    return cached;
  }
  const derived = scryptSync(passphrase, salt, 32);
  derivedKeyCache.set(cacheKey, derived);
  while (derivedKeyCache.size > DERIVED_KEY_CACHE_MAX) {
    const oldest = derivedKeyCache.keys().next();
    if (oldest.done) break;
    derivedKeyCache.delete(oldest.value);
  }
  return derived;
}

/**
 * Why a stored secret did not open: "not-sealed" when the value is not the envelope encrypt() writes (plain text, or
 * ciphertext of another format), "unreadable" when the envelope does not authenticate with this installation's
 * ENCRYPTION_KEY (another key sealed it, or the row is damaged).
 */
export type StoredSecretProblem = "not-sealed" | "unreadable";

/** A stored secret that is refused instead of being handed on as the secret. */
export class StoredSecretError extends BusinessError {
  readonly problem: StoredSecretProblem;

  constructor(problem: StoredSecretProblem, message = t("backend.crypto.storedSecretUnreadable")) {
    super(message);
    this.name = "StoredSecretError";
    this.problem = problem;
  }
}

/**
 * Encrypt a plaintext string using AES-256-GCM.
 * Returns "salt:iv:authTag:ciphertext" (all base64). Each encryption uses a
 * unique random salt so identical passphrases no longer collapse to one key.
 */
export function encrypt(plaintext: string): string {
  const passphrase = getPassphrase();
  const salt = randomBytes(SALT_LENGTH);
  const key = deriveKey(passphrase, salt);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${salt.toString("base64")}:${iv.toString("base64")}:${authTag.toString("base64")}:${encrypted.toString("base64")}`;
}

type Envelope = { salt: Buffer | string; iv: Buffer; tag: Buffer; data: Buffer };

/** One segment as encrypt() writes it: canonical base64, of `bytes` bytes when given (the ciphertext may be empty). */
function segment(text: string | undefined, bytes?: number): Buffer | null {
  if (text === undefined) return null;
  const decoded = Buffer.from(text, "base64");
  if (decoded.toString("base64") !== text) return null;
  return bytes === undefined || decoded.length === bytes ? decoded : null;
}

function parseEnvelope(value: string): Envelope | null {
  const parts = value.split(":");
  if (parts.length !== 4) return null;
  const [salt, iv, tag, data] = [segment(parts[0], SALT_LENGTH), segment(parts[1], IV_LENGTH), segment(parts[2], AUTH_TAG_LENGTH), segment(parts[3])];
  return salt && iv && tag && data ? { salt, iv, tag, data } : null;
}

function openEnvelope(envelope: Envelope, passphrase: string): string {
  const decipher = createDecipheriv(ALGORITHM, deriveKey(passphrase, envelope.salt), envelope.iv, { authTagLength: AUTH_TAG_LENGTH });
  decipher.setAuthTag(envelope.tag);
  return decipher.update(envelope.data, undefined, "utf8") + decipher.final("utf8");
}

function openWithInstalledKeys(envelope: Envelope, passphrase: string, refused?: (problem: StoredSecretProblem) => Error) {
  try {
    return { plaintext: openEnvelope(envelope, passphrase), previous: false };
  } catch {
    const previous = config.crypto.encryptionKeyPrevious;
    if (previous && previous !== passphrase) {
      try {
        return { plaintext: openEnvelope(envelope, previous), previous: true };
      } catch {
        // Both authentication failures have the same refusal.
      }
    }
    throw refused?.("unreadable") ?? new StoredSecretError("unreadable");
  }
}

/** True for a value in the envelope encrypt() writes, including the envelope of an empty string. */
export function isEncrypted(value: string): boolean {
  return parseEnvelope(value) !== null;
}

/**
 * Open a value sealed by encrypt(). Anything else is refused, never returned as it is: see StoredSecretProblem.
 * `refused` turns the problem into the caller's own error; without it a StoredSecretError is thrown. A missing
 * ENCRYPTION_KEY in production is reported as such, not as a refused secret.
 */
export function decrypt(ciphertext: string, refused?: (problem: StoredSecretProblem) => Error): string {
  return openStoredSecret(ciphertext, refused).plaintext;
}

/** The release step needs to distinguish current values from those still using the previous key. */
export function openStoredSecret(ciphertext: string, refused?: (problem: StoredSecretProblem) => Error) {
  const passphrase = getPassphrase();
  const envelope = parseEnvelope(ciphertext);
  if (!envelope) throw refused?.("not-sealed") ?? new StoredSecretError("not-sealed");
  return openWithInstalledKeys(envelope, passphrase, refused);
}

/** A copy or import during rotation must not put a retired envelope back into a column already swept. */
export function resealStoredSecret(value: string): string {
  if (!config.crypto.encryptionKeyPrevious) return value;
  const opened = openStoredSecret(value);
  return opened.previous ? encrypt(opened.plaintext) : value;
}

// compat(remove by 2027-06-30): ciphertext written before the salted envelope (2026-07-24): three segments, key derived with this fixed salt.
// Only the release step that re-seals what a database still holds and imports of packages exported back then open it; readers refuse it.
const LEGACY_SALT = "salt-vps-platform";

function parseLegacyEnvelope(value: string): Envelope | null {
  const parts = value.split(":");
  if (parts.length !== 3) return null;
  const [iv, tag, data] = [segment(parts[0], IV_LENGTH), segment(parts[1], AUTH_TAG_LENGTH), segment(parts[2])];
  return iv && tag && data ? { salt: LEGACY_SALT, iv, tag, data } : null;
}

/** True for three-segment ciphertext of a release before the salted envelope. */
export function isLegacyEnvelope(value: string): boolean {
  return parseLegacyEnvelope(value) !== null;
}

/**
 * The plain text of a secret that comes from outside this release's stored form: a configuration package (a file
 * from outside the hub) or a row an older release wrote. Sealed values are opened, three-segment ciphertext with the
 * fixed salt; both are refused like decrypt() refuses them when they do not open. Plain text is taken as it is.
 * An envelope with no ciphertext is an empty string whatever key sealed it (GCM keeps the length).
 */
export function openIncomingSecret(value: string, refused?: (problem: StoredSecretProblem) => Error): string {
  const envelope = parseEnvelope(value) ?? parseLegacyEnvelope(value);
  if (!envelope) return value;
  if (envelope.data.length === 0) return "";
  return openWithInstalledKeys(envelope, getPassphrase(), refused).plaintext;
}

/**
 * Outside rotation a portable envelope may arrive before its key. Older ciphertext and plain text need a fresh seal.
 */
export function sealIncomingSecret(value: string): string {
  return isEncrypted(value) ? resealStoredSecret(value) : encrypt(openIncomingSecret(value));
}
