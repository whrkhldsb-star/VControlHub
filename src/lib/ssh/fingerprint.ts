/** ssh2 supplies hex; OpenSSH displays the same SHA-256 digest as unpadded base64. */
export function canonicalHostKeyFingerprint(value?: string | null) {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const digest = trimmed.replace(/^SHA256:/i, "");
  if (/^[a-f\d]{64}$/i.test(digest)) return `SHA256:${Buffer.from(digest, "hex").toString("base64").replace(/=+$/, "")}`;
  if (/^[A-Za-z0-9+/]{43}=?$/.test(digest)) return `SHA256:${digest.replace(/=+$/, "")}`;
  return trimmed.replace(/^SHA256:/i, "SHA256:");
}
