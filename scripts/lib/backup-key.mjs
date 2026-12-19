import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

// Fixed parameters keep the cost independent of untrusted archive contents.
export function createBackupKeyCheck(key) {
  const salt = randomBytes(16);
  const digest = scryptSync(key, salt, 32);
  return { salt: salt.toString("hex"), digest: digest.toString("hex") };
}

// Match whole dotenv assignments so a key-looking line inside a different
// multiline value is preserved. Keep target comments and surrounding layout.
export function setRecoveryKey(content, quotedKey) {
  const assignment = /^([ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*)('(?:\\'|[^'])*'|"(?:\\"|[^"])*"|`(?:\\`|[^`])*`|[^#\r\n]*)([ \t]*(?:#[^\r\n]*)?)$/gm;
  let replaced = false;
  const result = content.replace(assignment, (line, prefix, name, _value, comment) => {
    if (name !== "ENCRYPTION_KEY") return line;
    replaced = true;
    return prefix + quotedKey + comment;
  });
  return replaced ? result : `${content}${content && !content.endsWith("\n") ? "\n" : ""}ENCRYPTION_KEY=${quotedKey}\n`;
}

export function readBackupKeyCheck(value) {
  if (value === undefined) return undefined;
  if (typeof value?.salt !== "string" || !/^[a-f0-9]{32}$/.test(value.salt) ||
      typeof value.digest !== "string" || !/^[a-f0-9]{64}$/.test(value.digest)) {
    throw new Error("Invalid ENCRYPTION_KEY check in backup manifest");
  }
  return { salt: value.salt, digest: value.digest };
}

export function matchesBackupKey(key, check) {
  const expected = Buffer.from(check.digest, "hex");
  const actual = scryptSync(key, Buffer.from(check.salt, "hex"), 32);
  return timingSafeEqual(expected, actual);
}
