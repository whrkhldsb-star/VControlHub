import { createCipheriv, generateKeyPairSync, randomBytes, scryptSync } from "node:crypto";
import { utils } from "ssh2";
import { beforeEach, describe, expect, it } from "vitest";

import { StoredSecretError, decrypt, encrypt } from "@/lib/crypto/service";
import { t } from "@/lib/i18n/service-translations";
import { generateEd25519KeyPair } from "@/test/helpers/ssh-keygen";
import {
  clearUnlockedSshKeyCacheForTests,
  decryptServerPassword,
  decryptSshKeyPassphrase,
  decryptSshPrivateKey,
  decryptStoredSshKey,
  encryptServerPassword,
  encryptSshPrivateKey,
  sealIncomingServerPassword,
} from "@/lib/ssh/ssh-key-crypto";

const SAMPLE_PRIVATE_KEY = "sample-openssh-private-key-for-crypto-test";

/** "iv:tag:data" with the fixed salt, as releases before the salted envelope sealed a value. */
function legacySeal(plaintext: string) {
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-gcm", scryptSync(process.env.ENCRYPTION_KEY!, "salt-vps-platform", 32), iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${data.toString("base64")}`;
}

describe("SSH credential crypto helpers", () => {
  it("round-trips SSH private keys", () => {
    const encrypted = encryptSshPrivateKey(SAMPLE_PRIVATE_KEY);

    expect(encrypted).not.toBe(SAMPLE_PRIVATE_KEY);
    expect(decryptSshPrivateKey(encrypted)).toBe(SAMPLE_PRIVATE_KEY);
  });

  it("round-trips server passwords with an explicit version prefix", () => {
    const encrypted = encryptServerPassword("plain-secret");

    expect(encrypted).toMatch(/^enc:v1:/);
    expect(decryptServerPassword(encrypted)).toBe("plain-secret");
    expect(decryptServerPassword(encrypted.slice("enc:v1:".length))).toBe("plain-secret");
  });

  it("refuses a stored key, passphrase or server password that is not sealed instead of using it as it is", () => {
    encrypt("derive this test's key");
    for (const [read, value, message] of [
      [decryptSshPrivateKey, SAMPLE_PRIVATE_KEY, "backend.ssh.storedKeyUnreadable"],
      [decryptSshKeyPassphrase, legacySeal("old passphrase"), "backend.ssh.storedKeyUnreadable"],
      [decryptServerPassword, "legacy-secret", "backend.server.storedPasswordUnreadable"],
      [decryptServerPassword, `enc:v1:${legacySeal("old password")}`, "backend.server.storedPasswordUnreadable"],
    ] as const) {
      expect(() => read(value)).toThrow(StoredSecretError);
      expect(() => read(value)).toThrow(t(message));
    }
    expect(decryptSshKeyPassphrase(null)).toBeUndefined();
  });

  it("brings server passwords from a package or an older release into their stored form", () => {
    const sealed = encryptServerPassword("kept");
    expect(sealIncomingServerPassword(sealed)).toBe(sealed);
    const bare = sealed.slice("enc:v1:".length);
    expect(sealIncomingServerPassword(bare)).toBe(bare);
    for (const [incoming, password] of [
      ["plain-secret", "plain-secret"],
      [legacySeal("old password"), "old password"],
      [`enc:v1:${legacySeal("old password")}`, "old password"],
      // What the reader returned for a prefix without an envelope: the whole value.
      ["enc:v1:not-an-envelope", "enc:v1:not-an-envelope"],
    ]) {
      const stored = sealIncomingServerPassword(incoming!);
      expect(stored).toMatch(/^enc:v1:/);
      expect(decrypt(stored.slice("enc:v1:".length))).toBe(password);
    }
  });
});

describe("decryptStoredSshKey", () => {
  const passphrase = " legacy pass ";
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  // ssh2's generator spoils about one ed25519 pair in 256 (see the helper); this suite failed at that rate.
  const openssh = generateEd25519KeyPair({ passphrase, cipher: "aes256-cbc", rounds: 4 });
  const legacyKeys = [
    ["OpenSSH (bcrypt KDF)", openssh.private],
    ["encrypted PKCS#8 PEM", rsa.privateKey.export({ format: "pem", type: "pkcs8", cipher: "aes-256-cbc", passphrase }).toString()],
    ["encrypted legacy RSA PEM", rsa.privateKey.export({ format: "pem", type: "pkcs1", cipher: "aes-256-cbc", passphrase }).toString()],
  ] as const;

  beforeEach(() => clearUnlockedSshKeyCacheForTests());

  it("returns null when no key is bound", () => {
    expect(decryptStoredSshKey(null, null)).toBeNull();
    expect(decryptStoredSshKey({ teamId: null, privateKey: null, passphrase: null }, null)).toBeNull();
  });

  it("returns keys stored without a passphrase unchanged", () => {
    expect(decryptStoredSshKey({ teamId: null, privateKey: encryptSshPrivateKey(SAMPLE_PRIVATE_KEY), passphrase: null }, null))
      .toEqual({ privateKey: SAMPLE_PRIVATE_KEY });
  });

  it.each(legacyKeys)("unlocks a passphrase-protected %s for prompt-free clients", (_name, privateKey) => {
    const stored = { teamId: null, privateKey: encryptSshPrivateKey(privateKey), passphrase: encrypt(passphrase) };
    const unlocked = decryptStoredSshKey(stored, null);

    expect(unlocked?.passphrase).toBeUndefined();
    // ssh2 parses it without a passphrase, and so does `ssh -i` in BatchMode.
    const parsed = utils.parseKey(unlocked!.privateKey);
    expect(parsed).not.toBeInstanceOf(Error);
    expect(decryptStoredSshKey(stored, null)).toEqual(unlocked);
  });

  it("hands the passphrase to ssh2 when the key cannot be unlocked here", () => {
    const stored = { teamId: null, privateKey: encryptSshPrivateKey(openssh.private), passphrase: encrypt("wrong") };
    expect(decryptStoredSshKey(stored, null)).toEqual({ privateKey: openssh.private, passphrase: "wrong" });
  });
});
