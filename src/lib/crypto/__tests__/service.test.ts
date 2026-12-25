import { createCipheriv, randomBytes, scryptSync } from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { decryptJsonCredentials } from "../json-credentials";
import { ValidationError } from "@/lib/errors";
import {
  StoredSecretError, decrypt, encrypt, isEncrypted, isLegacyEnvelope, openIncomingSecret, openStoredSecret, sealIncomingSecret,
} from "@/lib/crypto/service";

/** Ciphertext as releases before the salted envelope wrote it: "iv:tag:data" with the fixed salt. */
function legacySeal(plaintext: string, passphrase: string) {
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-gcm", scryptSync(passphrase, "salt-vps-platform", 32), iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${data.toString("base64")}`;
}

function refusal(read: () => unknown) {
  try {
    read();
  } catch (error) {
    return error;
  }
  throw new Error("expected the value to be refused");
}

describe("crypto service", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("ENCRYPTION_KEY", "test-passphrase-for-the-envelope");
    vi.stubEnv("ENCRYPTION_KEY_PREVIOUS", undefined);
    vi.stubEnv("NODE_ENV", "test");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("encrypt + decrypt round-trip", () => {
    it("round-trips ASCII", () => {
      const ct = encrypt("hello world");
      expect(ct).not.toBe("hello world");
      expect(isEncrypted(ct)).toBe(true);
      expect(decrypt(ct)).toBe("hello world");
    });

    it("round-trips Chinese + emoji", () => {
      const sample = "密码-混合-🛡️-测试-1";
      const ct = encrypt(sample);
      expect(decrypt(ct)).toBe(sample);
    });

    it("round-trips an empty string through a four-segment envelope", () => {
      const ct = encrypt("");
      expect(ct.split(":")).toHaveLength(4);
      expect(isEncrypted(ct)).toBe(true);
      expect(decrypt(ct)).toBe("");
    });

    it("produces a different ciphertext for the same plaintext (random IV)", () => {
      const a = encrypt("same input");
      const b = encrypt("same input");
      expect(a).not.toBe(b);
      expect(decrypt(a)).toBe("same input");
      expect(decrypt(b)).toBe("same input");
    });
  });

  it("opens sealed credential objects and refuses plain JSON, non-objects and unauthenticated envelopes", () => {
    const read = (stored: string) => decryptJsonCredentials(stored, "corrupt fixture");
    for (const json of ["[]", "42", "null", '"value"', "{"]) {
      expect(() => read(json)).toThrow(ValidationError);
      expect(() => read(encrypt(json))).toThrow("corrupt fixture");
    }
    expect(read(encrypt('{"field":1}'))).toEqual({ field: 1 });
    expect(() => read('{"field":1}')).toThrow("corrupt fixture");
    const envelope = encrypt('{"field":1}').split(":");
    envelope[2] = Buffer.alloc(16).toString("base64");
    expect(() => read(envelope.join(":"))).toThrow(ValidationError);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ENCRYPTION_KEY", "");
    expect(() => read(envelope.join(":"))).toThrow(/ENCRYPTION_KEY/);
  });

  it("reads either key during rotation, writes only the new one and rewraps old imports", () => {
    const old = encrypt("old");
    const legacy = legacySeal("earlier", process.env.ENCRYPTION_KEY!);
    vi.stubEnv("ENCRYPTION_KEY_PREVIOUS", process.env.ENCRYPTION_KEY);
    vi.stubEnv("ENCRYPTION_KEY", "new-key");
    const fresh = encrypt("new");
    const copied = sealIncomingSecret(old);
    expect(openStoredSecret(old)).toEqual({ plaintext: "old", previous: true });
    expect(openStoredSecret(fresh)).toEqual({ plaintext: "new", previous: false });
    expect(sealIncomingSecret(fresh)).toBe(fresh);
    expect(openIncomingSecret(legacy)).toBe("earlier");
    vi.stubEnv("ENCRYPTION_KEY_PREVIOUS", undefined);
    expect(decrypt(fresh)).toBe("new");
    expect(decrypt(copied)).toBe("old");
    expect(refusal(() => decrypt(old))).toMatchObject({ problem: "unreadable" });
  });

  it("refuses once with the original problem when neither key works", () => {
    const foreign = encrypt("");
    vi.stubEnv("ENCRYPTION_KEY", "new-key");
    vi.stubEnv("ENCRYPTION_KEY_PREVIOUS", "older-key");
    const refused = vi.fn((reason: string) => new ValidationError(reason));
    expect(() => decrypt(foreign, refused)).toThrow("unreadable");
    expect(refused).toHaveBeenCalledExactlyOnceWith("unreadable");
    expect(() => decrypt("plain", refused)).toThrow("not-sealed");
    expect(() => sealIncomingSecret(foreign)).toThrow(StoredSecretError);
  });

  describe("isEncrypted", () => {
    it("returns true for an encrypt() result", () => {
      expect(isEncrypted(encrypt("hi"))).toBe(true);
    });
    it("returns false for plain text", () => {
      expect(isEncrypted("just text")).toBe(false);
    });
    it("returns false for colon-separated text that is not exactly the envelope encrypt() writes", () => {
      const [salt, iv, tag, data] = encrypt("hi").split(":");
      expect(isEncrypted("only:one:colon:extra")).toBe(false);
      expect(isEncrypted("a:b")).toBe(false);
      expect(isEncrypted("")).toBe(false);
      expect(isEncrypted(`${salt}${salt}:${iv}:${tag}:${data}`)).toBe(false);
      expect(isEncrypted(`${salt}:${iv}:${tag!.slice(0, 16)}:${data}`)).toBe(false);
      expect(isEncrypted(`${salt}:${iv}:${tag}:${data}!`)).toBe(false);
      expect(isEncrypted(legacySeal("hi", "test-passphrase-for-the-envelope"))).toBe(false);
    });
  });

  describe("refusals", () => {
    it("refuses plain text and three-segment ciphertext as not sealed instead of returning them", () => {
      for (const value of ["not-a-real-ciphertext", "abc:def:ghi", legacySeal("legacy-secret", "test-passphrase-for-the-envelope")]) {
        const error = refusal(() => decrypt(value));
        expect(error).toBeInstanceOf(StoredSecretError);
        expect(error).toMatchObject({ problem: "not-sealed", code: "BUSINESS_RULE_FAILED" });
      }
    });

    it("refuses an envelope that does not authenticate as unreadable (AES-GCM integrity)", () => {
      const ct = encrypt("do-not-touch");
      const [saltB64, ivB64, tagB64, dataB64] = ct.split(":");
      const tag = Buffer.from(tagB64!, "base64");
      tag[0]! ^= 1;
      expect(refusal(() => decrypt(`${saltB64}:${ivB64}:${tag.toString("base64")}:${dataB64}`))).toMatchObject({ problem: "unreadable" });
      vi.stubEnv("ENCRYPTION_KEY", "another-installation-key");
      expect(refusal(() => decrypt(ct))).toMatchObject({ problem: "unreadable" });
    });

    it("hands the problem to the caller's own error", () => {
      const refused = (problem: string) => new ValidationError(`refused: ${problem}`);
      expect(() => decrypt("plain", refused)).toThrow("refused: not-sealed");
      const otherSalt = encrypt("x").replace(/^[^:]+/, Buffer.alloc(16).toString("base64"));
      expect(() => decrypt(otherSalt, refused)).toThrow("refused: unreadable");
    });
  });

  describe("secrets from outside this release's stored form", () => {
    it("opens envelopes and older three-segment ciphertext, and takes plain text as it is", () => {
      const legacy = legacySeal("legacy-secret", "test-passphrase-for-the-envelope");
      expect(isLegacyEnvelope(legacy)).toBe(true);
      expect(isLegacyEnvelope("abc:def:ghi")).toBe(false);
      expect(openIncomingSecret(legacy)).toBe("legacy-secret");
      expect(openIncomingSecret(encrypt("sealed"))).toBe("sealed");
      expect(openIncomingSecret("abc:def:ghi")).toBe("abc:def:ghi");
      expect(openIncomingSecret("plain")).toBe("plain");
    });

    it("reads an envelope without ciphertext as empty whatever key sealed it", () => {
      const emptyUnderAnotherKey = encrypt("");
      const emptyLegacy = legacySeal("", "older-installation-key");
      vi.stubEnv("ENCRYPTION_KEY", "another-installation-key");
      expect(openIncomingSecret(emptyUnderAnotherKey)).toBe("");
      expect(openIncomingSecret(emptyLegacy)).toBe("");
    });

    it("refuses older ciphertext sealed under another key instead of taking it as plain text", () => {
      const legacy = legacySeal("legacy-secret", "older-installation-key");
      expect(refusal(() => openIncomingSecret(legacy))).toMatchObject({ problem: "unreadable" });
      expect(() => sealIncomingSecret(legacy)).toThrow(StoredSecretError);
    });

    it("stores an envelope as it is, seals plain text and seals older ciphertext again in the salted envelope", () => {
      const sealed = encrypt("kept");
      expect(sealIncomingSecret(sealed)).toBe(sealed);
      const fromPlain = sealIncomingSecret("plain");
      expect(isEncrypted(fromPlain)).toBe(true);
      expect(decrypt(fromPlain)).toBe("plain");
      const resealed = sealIncomingSecret(legacySeal("legacy-secret", "test-passphrase-for-the-envelope"));
      expect(resealed.split(":")).toHaveLength(4);
      expect(decrypt(resealed)).toBe("legacy-secret");
    });
  });

  describe("production key guard", () => {
    it("throws in production when ENCRYPTION_KEY is missing", () => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("ENCRYPTION_KEY", "");
      expect(() => encrypt("x")).toThrow(/ENCRYPTION_KEY/);
    });
  });
});
