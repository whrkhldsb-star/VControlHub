import { decrypt, encrypt } from "@/lib/crypto/service";
import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { completeWebdavConfigSchema, parseSavedWebdavConfig } from "./webdav-config";
import type { UpdateStorageNodeInput } from "./schema";

export const STORAGE_NODE_SERVER_INCLUDE = {
  agentFileShare: { select: { serverId: true, seenAt: true, writable: true } },
  server: {
    select: {
      id: true,
      name: true,
      host: true,
      port: true,
      operatingSystem: true,
      username: true,
    },
  },
} as const;

function readWebdavConfig(ciphertext?: string | null) {
  if (!ciphertext) return undefined;
  try {
    const saved = parseSavedWebdavConfig(JSON.parse(decrypt(ciphertext)));
    if (saved.success) return saved.data;
  } catch { /* A damaged encrypted value has the same public error as an invalid configuration. */ }
  throw new ValidationError(t("backend.webdav.configurationInvalid"));
}

export function publicWebdavConfig(ciphertext?: string | null) {
  // A damaged legacy configuration must not break the entire node list.
  try {
    const config = readWebdavConfig(ciphertext);
    return config ? { url: config.url, authType: config.authType, username: config.username,
      hasPassword: Boolean(config.password), hasToken: Boolean(config.token) } : null;
  } catch { return null; }
}

export function safeNodeDto<T extends { webdavConfigEncrypted?: string | null }>(node: T) {
  const { webdavConfigEncrypted, ...safe } = node;
  // Do not expose legacy password fields either, including rows read during rolling upgrades.
  Reflect.deleteProperty(safe, "password");
  Reflect.deleteProperty(safe, "webdavConfig");
  return { ...safe, webdavConfig: publicWebdavConfig(webdavConfigEncrypted) };
}

export function encryptWebdavConfig(input: NonNullable<UpdateStorageNodeInput["webdavConfig"]>, ciphertext?: string | null) {
  const previous = ciphertext ? readWebdavConfig(ciphertext) : undefined;
  // Never forward stored secrets to a new endpoint/account without explicit replacement.
  const sameIdentity = previous?.url === input.url && previous?.authType === input.authType
    && (input.authType !== "basic" || previous.username === input.username);
  const config = completeWebdavConfigSchema.parse(input.authType === "basic"
    ? { url: input.url, authType: input.authType, username: input.username,
        password: input.password || (sameIdentity ? previous?.password : undefined) }
    : { url: input.url, authType: input.authType,
        token: input.token || (sameIdentity ? previous?.token : undefined) });
  if (ciphertext && previous && JSON.stringify(config) === JSON.stringify(previous)) return ciphertext;
  return encrypt(JSON.stringify(config));
}
