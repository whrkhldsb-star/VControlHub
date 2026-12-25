/**
 * SSH private keys, their passphrases and server login passwords as the database stores them: sealed by
 * encrypt() (a server password behind the "enc:v1:" prefix). A stored value that is not sealed, or does not open
 * with this installation's ENCRYPTION_KEY, is refused with a StoredSecretError; it is never used as it is. The
 * release step (scripts/seal-stored-secrets.ts) sealed what older releases stored in plain text.
 */

import { createHash, createPrivateKey } from "node:crypto";
import { parsePrivateKey } from "sshpk";

import { StoredSecretError, decrypt, encrypt, isEncrypted, isLegacyEnvelope, openIncomingSecret, resealStoredSecret, type StoredSecretProblem } from "@/lib/crypto/service";
import { t } from "@/lib/i18n/service-translations";

/**
 * Prisma projection for every SSH key that will open a connection. Keys
 * imported before 2026-10-08 may still carry a passphrase; selecting only
 * `privateKey` silently broke commands, monitoring, backups and SFTP storage
 * for them while the terminal kept working.
 */
export const SSH_KEY_CREDENTIAL_SELECT = { teamId: true, privateKey: true, passphrase: true } as const;

export type StoredSshKey = { teamId?: string | null; privateKey?: string | null; passphrase?: string | null };

export function assertSshKeyTeam(key: StoredSshKey, serverTeamId: string | null | undefined) {
  if (serverTeamId === undefined || key.teamId !== serverTeamId) {
    throw new Error("SSH key does not belong to the server's customer");
  }
}

const SERVER_PASSWORD_PREFIX = "enc:v1:";

/** The envelope of a stored server password: the value behind the "enc:v1:" prefix, or the whole value without it. */
export function serverPasswordEnvelope(value: string): string {
  return value.startsWith(SERVER_PASSWORD_PREFIX) ? value.slice(SERVER_PASSWORD_PREFIX.length) : value;
}

/** Encrypt a server login password before database storage. */
export function encryptServerPassword(plainPassword: string): string {
  return `${SERVER_PASSWORD_PREFIX}${encrypt(plainPassword)}`;
}

const passwordRefused = (problem: StoredSecretProblem) => new StoredSecretError(problem, t("backend.server.storedPasswordUnreadable"));
const keyRefused = (problem: StoredSecretProblem) => new StoredSecretError(problem, t("backend.ssh.storedKeyUnreadable"));

/** Decrypt a server login password retrieved from the database (refused unless sealed, see the module comment). */
export function decryptServerPassword(storedPassword: string): string {
  return decrypt(serverPasswordEnvelope(storedPassword), passwordRefused);
}

export function resealStoredServerPassword(value: string): string {
  const payload = serverPasswordEnvelope(value);
  const current = resealStoredSecret(payload);
  return current === payload ? value : SERVER_PASSWORD_PREFIX + current;
}

/**
 * Keep a current envelope with or without its prefix. New seals always carry the prefix.
 */
export function sealIncomingServerPassword(value: string): string {
  const payload = serverPasswordEnvelope(value);
  if (isEncrypted(payload)) return resealStoredServerPassword(value);
  return encryptServerPassword(isLegacyEnvelope(payload) ? openIncomingSecret(payload, passwordRefused) : value);
}

/** Encrypt a private key before database storage. */
export function encryptSshPrivateKey(plainKey: string): string {
  return encrypt(plainKey);
}

/** Decrypt a private key retrieved from the database (refused unless sealed). */
export function decryptSshPrivateKey(storedKey: string): string {
  return decrypt(storedKey, keyRefused);
}

/** Decrypt an SSH key passphrase retrieved from the database: undefined when none is stored, refused unless sealed. */
export function decryptSshKeyPassphrase(stored: string | null | undefined): string | undefined {
  return stored ? decrypt(stored, keyRefused) : undefined;
}

const UNLOCKED_KEY_CACHE_LIMIT = 64;
const unlockedKeys = new Map<string, string>();

function unlockPrivateKey(privateKey: string, passphrase: string): string {
  let content = privateKey.trim();
  if (content.startsWith("-----BEGIN ") && !content.startsWith("-----BEGIN OPENSSH ")) {
    // Encrypted PKCS#8 and legacy PEM ciphers are OpenSSL formats.
    content = createPrivateKey({ key: content, passphrase }).export({ format: "pem", type: "pkcs8" }).toString();
  }
  return parsePrivateKey(content, "auto", { passphrase }).toString("openssh");
}

/**
 * Decrypt a stored key into material every SSH client can use without a
 * prompt: the ssh2 library, and the OpenSSH CLI that runs commands with
 * `BatchMode=yes`. Passphrase-protected legacy keys are unlocked once per
 * process (the OpenSSH bcrypt KDF costs ~100 ms of blocking CPU) and cached by
 * ciphertext, so a re-imported key never reuses a stale entry. When the format
 * cannot be unlocked here, the passphrase is returned for ssh2 to try.
 */
export function decryptStoredSshKey(key: StoredSshKey | null | undefined, serverTeamId: string | null | undefined): { privateKey: string; passphrase?: string } | null {
  if (!key?.privateKey) return null;
  assertSshKeyTeam(key, serverTeamId);
  const privateKey = decryptSshPrivateKey(key.privateKey);
  const passphrase = decryptSshKeyPassphrase(key.passphrase);
  if (!passphrase) return { privateKey };

  const cacheKey = createHash("sha256").update(key.privateKey).update("\0").update(key.passphrase ?? "").digest("hex");
  const cached = unlockedKeys.get(cacheKey);
  if (cached) return { privateKey: cached };
  try {
    const unlocked = unlockPrivateKey(privateKey, passphrase);
    if (unlockedKeys.size >= UNLOCKED_KEY_CACHE_LIMIT) unlockedKeys.delete(unlockedKeys.keys().next().value!);
    unlockedKeys.set(cacheKey, unlocked);
    return { privateKey: unlocked };
  } catch {
    return { privateKey, passphrase };
  }
}

/** Test-only: forget unlocked keys. */
export function clearUnlockedSshKeyCacheForTests() {
  unlockedKeys.clear();
}
