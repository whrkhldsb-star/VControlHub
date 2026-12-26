import { apiCopy } from "@/lib/i18n/api-copy";
import { parseSavedWebdavConfig } from "./webdav-config";
import { decrypt, encrypt } from "@/lib/crypto/service";
import { ValidationError } from "@/lib/errors";
import { validateWebhookUrlSyntax } from "@/lib/security/webhook-url";
import { isUnsafePublicHttpHost } from "@/lib/security/public-http-url";

export type WebDavConfig = ReturnType<typeof validateWebDavConfig>;
export type WebDavStorageNode = { basePath: string; webdavConfigEncrypted?: string | null };

/** Configuration errors deliberately never include input values or Zod issues. */
export function validateWebDavConfig(input: unknown) {
  const result = parseSavedWebdavConfig(input);
  if (!result.success) throw new ValidationError(apiCopy("apiCopy.invalid.webdav.configuration.e517461f"));
  const { url: endpoint, authType, username, password, token } = result.data;
  const safe = validateWebhookUrlSyntax(endpoint);
  if (!safe.ok || /[#?\\\s]/.test(endpoint)) throw new ValidationError(apiCopy("apiCopy.webdav.endpoint.must.be.a.public.https.url.without.credentials.q.3cf5212c"));
  const url = new URL(endpoint);
  if (isUnsafePublicHttpHost(url.hostname)) throw new ValidationError(apiCopy("apiCopy.webdav.endpoint.must.be.public.https.3b48c05b"));
  // Reject encoded traversal/separators before URL/path normalization can hide them.
  const rawPath = endpoint.replace(/^https:\/\/[^/]+/i, "");
  if (rawPath.split("/").some((part) => part === "." || part === "..") || /%(?:2e|2f|5c|25|00)/i.test(rawPath)) throw new ValidationError(apiCopy("apiCopy.invalid.webdav.endpoint.path.7f11dbe9"));
  return authType === "basic" ? { endpoint, authType, username: username!, password: password! } as const : { endpoint, authType, token: token! } as const;
}
export function encryptWebDavConfig(input: unknown): string {
  const { endpoint, ...auth } = validateWebDavConfig(input);
  return encrypt(JSON.stringify({ url: endpoint, ...auth }));
}
export function resolveStorageWebDavCredentials(node: { webdavConfigEncrypted?: string | null }): WebDavConfig {
  try {
    if (!node.webdavConfigEncrypted) throw new Error();
    return validateWebDavConfig(JSON.parse(decrypt(node.webdavConfigEncrypted)));
  } catch {
    throw new ValidationError(apiCopy("apiCopy.invalid.or.unavailable.webdav.encrypted.configuration.8e1fa025"));
  }
}
