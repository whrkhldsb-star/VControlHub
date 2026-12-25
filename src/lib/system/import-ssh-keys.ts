import { createHash } from "node:crypto";
import { utils } from "ssh2";
import { ValidationError } from "@/lib/errors";
import { isEncrypted, openIncomingSecret, resealStoredSecret } from "@/lib/crypto/service";
import { normalizeImportedSshKey } from "@/lib/server/ssh-keys";
import { encryptSshPrivateKey } from "@/lib/ssh/ssh-key-crypto";
import type { ExportFile } from "./config-schema";

type Key = ExportFile["tables"]["sshKeys"][number];

/** Validate the identity even when the file carries only its public half. */
export async function importKeyMaterial(row: Key, store: boolean) {
  if (!row.publicKey.trim()) throw new ValidationError("IMPORT_SSH_IDENTITY");
  if (!row.privateKey) {
    const key = utils.parseKey(row.publicKey);
    if (key instanceof Error || Array.isArray(key) || key.isPrivateKey() || row.passphrase ||
        row.fingerprint !== "SHA256:" + createHash("sha256").update(key.getPublicSSH()).digest("base64").replace(/=+$/, "")) {
      throw new ValidationError("IMPORT_SSH_IDENTITY");
    }
    return { publicKey: row.publicKey, privateKey: null, passphrase: null };
  }
  // A package carries the key as its source stored it: sealed (possibly in the format of releases before
  // 2026-07-24) or plain. Only a current envelope of an unchanged key is kept as it is.
  const privateKey = openIncomingSecret(row.privateKey);
  const key = await normalizeImportedSshKey({ privateKey, publicKey: row.publicKey, passphrase: row.passphrase ? openIncomingSecret(row.passphrase) : undefined });
  if (key.fingerprint !== row.fingerprint) throw new ValidationError("IMPORT_SSH_IDENTITY");
  const keepEnvelope = isEncrypted(row.privateKey) && privateKey === key.privateKey;
  if (!store) return { publicKey: key.publicKey, privateKey: row.privateKey, passphrase: null };
  return { publicKey: key.publicKey, privateKey: keepEnvelope ? resealStoredSecret(row.privateKey) : encryptSshPrivateKey(key.privateKey), passphrase: null };
}
