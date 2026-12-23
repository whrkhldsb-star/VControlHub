import { z } from "zod";
import { firstSchemaSentence } from "@/lib/i18n/schema-copy";
import { ValidationError } from "@/lib/errors";
import { normalizeStorageRelativePath } from "./path-utils";
import { storageDriverCapabilities, storageDriverNames, type StorageDriverName } from "./drivers/capabilities";

import { MAX_EDITABLE_FILE_SIZE_BYTES } from "@/lib/storage/mime-constants";
import { t } from "@/lib/i18n/service-translations";
import { safeNormalizePublicBaseUrl } from "./direct-access-url";

export const storageAccessModeSchema = z.enum(["PROXY", "DIRECT", "AUTO"]);
const storageDriverSchema = z.enum(storageDriverNames);

const publicBaseUrlSchema = z
  .string()
  .trim()
  .max(2048, "Direct access base URL is too long")
  .optional()
  .or(z.literal(""))
  .superRefine((value, ctx) => {
    if (!value) return;
    const result = safeNormalizePublicBaseUrl(value);
    if (!result.ok) {
      ctx.addIssue({ code: "custom", message: result.error });
    }
  });

export const webdavConfigSchema = z.object({
  url: z.string().trim().max(2048).refine((value) => {
    try {
      const url = new URL(value);
      return /^https:\/\//i.test(value) && url.protocol === "https:" && Boolean(url.hostname)
        && !url.username && !url.password && !url.search && !url.hash
        && !/[\\\s\u0000-\u001f\u007f]/.test(value);
    } catch { return false; }
  }, "WebDAV requires an HTTPS URL without embedded credentials, query or fragment"),
  authType: z.enum(["basic", "bearer"]),
  username: z.string().trim().max(255).optional(),
  password: z.string().max(4096).optional(),
  token: z.string().max(8192).refine((value) => !/[\r\n]/.test(value), "Invalid bearer token").optional(),
}).strict();

export const completeWebdavConfigSchema = webdavConfigSchema.superRefine((value, ctx) => {
  if (value.authType === "basic" && (!value.username || !value.password)) {
    ctx.addIssue({ code: "custom", message: "WebDAV basic authentication requires username and password" });
  }
  if (value.authType === "bearer" && !value.token?.trim()) {
    ctx.addIssue({ code: "custom", message: "WebDAV bearer authentication requires a token" });
  }
});

function validateWebdavBoundary(value: { driver?: StorageDriverName; serverId?: string | null; directAccessMode?: string; publicBaseUrl?: string; webdavConfig?: unknown }, ctx: z.RefinementCtx) {
  if (!value.driver) return;
  const capabilities = storageDriverCapabilities[value.driver];
  if (capabilities.serverBinding === "file-share" && ((value.directAccessMode && value.directAccessMode !== "PROXY") || value.publicBaseUrl)) {
    ctx.addIssue({ code: "custom", path: ["directAccessMode"], message: t("backend.fileAgent.proxy") });
  }
  if (capabilities.rootIdentity === "endpoint-config") {
    if (value.serverId) ctx.addIssue({ code: "custom", path: ["serverId"], message: "WebDAV cannot be bound to a server" });
    if (value.directAccessMode && value.directAccessMode !== "PROXY") ctx.addIssue({ code: "custom", path: ["directAccessMode"], message: "WebDAV only supports proxy access" });
    if (value.publicBaseUrl) ctx.addIssue({ code: "custom", path: ["publicBaseUrl"], message: "WebDAV cannot expose a public base URL" });
  } else if (value.webdavConfig) {
    ctx.addIssue({ code: "custom", path: ["webdavConfig"], message: "WebDAV configuration requires the WEBDAV driver" });
  }
}

export const createStorageNodeSchema = z.object({
  webdavConfig: completeWebdavConfigSchema.optional(),
  name: z.string().trim().min(2, "Storage node name must be at least 2 characters").max(64, "Storage node name must be at most 64 characters"),
  driver: storageDriverSchema,
  basePath: z.string().trim().min(1, "Storage root path is required").max(255, "Storage root path is too long"),
  directAccessMode: storageAccessModeSchema.optional().default("PROXY"),
  publicBaseUrl: publicBaseUrlSchema,
  directAccessExpiresSeconds: z.coerce.number().int().min(60, "Direct access link must be at least 60 seconds").max(86400, "Direct access link must be at most 24 hours").optional().default(300),
  isDefault: z.boolean().optional().default(false),
  host: z.string().trim().max(255, "Hostname is too long").optional(),
  port: z.coerce.number().int().min(1, "Port must be at least 1").max(65535, "Port must be at most 65535").optional(),
  username: z.string().trim().max(64, "Username is too long").optional(),
  password: z.string().max(4096, "Password is too long").optional(),
  serverId: z.string().trim().optional(),
}).superRefine((value, ctx) => {
  validateWebdavBoundary(value, ctx);
  const { serverBinding, rootIdentity } = storageDriverCapabilities[value.driver];
  if (serverBinding === "file-share" && (!value.serverId || value.basePath !== "/")) {
    ctx.addIssue({ code: "custom", path: ["serverId"], message: t("backend.fileAgent.binding") });
  }
  // A storage node has no SSH credential of its own: the key or password comes from the bound server.
  // An SFTP node created from a remote host alone was accepted and could never connect.
  if (serverBinding === "ssh" && !value.serverId) {
    ctx.addIssue({ code: "custom", path: ["serverId"], message: t("backend.storage.sftpNeedsServer") });
  }
  if (rootIdentity === "endpoint-config" && !value.webdavConfig) ctx.addIssue({ code: "custom", path: ["webdavConfig"], message: t("backend.webdav.configurationRequired") });
  if (value.directAccessMode !== "PROXY" && !value.publicBaseUrl) {
    ctx.addIssue({ code: "custom", path: ["publicBaseUrl"], message: t("backend.storage.urlRequired") });
  }
});

export const updateStorageNodeSchema = z.object({
  webdavConfig: webdavConfigSchema.optional(),
  storageNodeId: z.string().trim().min(1, "Storage node is required"),
  name: z.string().trim().min(2, "Storage node name must be at least 2 characters").max(64, "Storage node name must be at most 64 characters").optional(),
  driver: storageDriverSchema.optional(),
  basePath: z.string().trim().min(1, "Storage root path is required").max(255, "Storage root path is too long").optional(),
  directAccessMode: storageAccessModeSchema.optional(),
  publicBaseUrl: publicBaseUrlSchema,
  directAccessExpiresSeconds: z.coerce.number().int().min(60, "Direct access link must be at least 60 seconds").max(86400, "Direct access link must be at most 24 hours").optional(),
  isDefault: z.boolean().optional(),
  host: z.string().trim().max(255, "Hostname is too long").optional().nullable(),
  port: z.coerce.number().int().min(1, "Port must be at least 1").max(65535, "Port must be at most 65535").optional().nullable(),
  username: z.string().trim().max(64, "Username is too long").optional().nullable(),
  password: z.string().max(4096, "Password is too long").optional().nullable(),
  serverId: z.string().trim().optional().nullable(),
}).superRefine(validateWebdavBoundary);

export const createFileEntrySchema = z.object({
  storageNodeId: z.string().trim().min(1, "Storage node is required"),
  name: z.string().trim().min(1, "Filename is required").max(255, "Filename is too long"),
  entryType: z.enum(["FILE", "DIRECTORY"]),
  mimeType: z.string().trim().max(255, "MIME type is too long").optional(),
  size: z.coerce.number().int().min(0, "File size cannot be negative").optional(),
  checksumSha256: z.string().trim().max(128, "Checksum is too long").optional(),
  relativePath: z.string().trim().min(1, "Relative path is required").max(1024, "Relative path is too long"),
  parentId: z.string().trim().optional(),
});

/** Validate the exact path and metadata an upload will put in the index before it writes any bytes. */
export function validateStorageFileIndex(input: {
  storageNodeId: string;
  relativePath: string;
  size: number;
  mimeType?: string | null;
}) {
  const normalized = normalizeStorageRelativePath(input.relativePath);
  if (!normalized.ok) throw new ValidationError(normalized.reason);
  const result = createFileEntrySchema.safeParse({
    ...input,
    relativePath: normalized.path,
    name: normalized.path.slice(normalized.path.lastIndexOf("/") + 1),
    entryType: "FILE",
    mimeType: input.mimeType ?? undefined,
  });
  if (!result.success) throw new ValidationError(firstSchemaSentence(result.error));
  return { ...result.data, size: input.size, entryType: "FILE" as const };
}

export const fileEntryMutationSchema = z.object({
  fileEntryId: z.string().trim().min(1, "File entry is required"),
});

export type CreateStorageNodeInput = z.input<typeof createStorageNodeSchema>;
export type UpdateStorageNodeInput = z.input<typeof updateStorageNodeSchema>;
export type CreateFileEntryInput = z.infer<typeof createFileEntrySchema>;
export type FileEntryMutationInput = z.infer<typeof fileEntryMutationSchema>;

// === API route inline zod schemas for storage routes ===
//
// Background: 8 storage routes (`archive-download`, `direct-access`, `local`,
// `sftp`, `sftp-download`, `sftp-ops`, `sftp-stale-inventory`, `sftp-sync`)
// used to inline `z.object({...})` either at module scope or inside
// `parseSearchParams(...)` calls. To centralise the boundary (so that the
// audit script can verify coverage), each route now imports the relevant
// schema from this file. Behaviour is identical to the inline versions:
// same keys, same validators, same defaults.

// Shared "node + relative path" query schema for content download endpoints
// (archive-download, sftp-download). Both routes accept optional `nodeId`
// and optional `path` — the application layer decides what to do when the
// caller omits them.
export const storageFileQuerySchema = z.object({
  nodeId: z.string().trim().min(1).optional(),
  path: z.string().min(1).optional(),
});

// SFTP directory listing query schema. Differs from `storageFileQuerySchema`
// only in that `path` defaults to `/` (root of the SFTP node).
export const sftpListQuerySchema = z.object({
  nodeId: z.string().trim().min(1).optional(),
  path: z.string().min(1).default("/"),
  limit: z.coerce.number().int().min(1).max(5000).optional().default(2000),
});

// Content download query schema. Shared by sftp-download and local
// (used by the LOCAL driver GET handler in `local/route.ts`). Extends
// `storageFileQuerySchema` with an optional `download` flag —
// `?download=1` asks the server to send a
// `Content-Disposition: attachment` header. Coerces the string value to a
// boolean.
export const contentDownloadQuerySchema = storageFileQuerySchema.extend({
  download: z
    .string()
    .optional()
    .transform((value) => value === "1" || value === "true"),
});

// SFTP-OPS POST body: action enum + target path + optional
// newPath/content/isDirectory. `action` is exported separately so call
// sites can narrow types if they want to.
export const sftpOpsActionSchema = z.enum(["delete", "rename", "read", "write"]);
// Inline write content is capped to the same editable-file budget used by
// local storage editors — unbounded strings would OOM the API process.
export const sftpOpsBodySchema = z.object({
  nodeId: z.string().min(1),
  action: sftpOpsActionSchema,
  path: z.string().min(1),
  newPath: z.string().optional(),
  content: z.string().max(MAX_EDITABLE_FILE_SIZE_BYTES).optional(),
  isDirectory: z.boolean().optional(),
  /**
   * Optimistic-lock token for `action: "write"`: the sha256 of the bytes the
   * editor loaded. The write is refused with 409 if the remote file no longer
   * holds them. Optional for non-editor callers, for whom a *missing* token
   * means "overwrite blind"; the editor always sends one.
   */
  expectedContentVersion: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /**
   * The modification time the editor loaded. It proves nothing about the bytes:
   * a save that carries only this (an editor page loaded before saves carried
   * the digest) is refused with 409 and a request to reload the page.
   */
  expectedLastModifiedMs: z.number().int().nonnegative().optional(),
});

// SFTP stale inventory POST body: optional nodeId + maxDepth + dryRun +
// reason. `reason` is short text the operator can attach to the audit log.
export const sftpStaleInventoryBodySchema = z.object({
  nodeId: z.string().min(1).optional(),
  maxDepth: z.number().int().min(0).max(10).optional(),
  dryRun: z.boolean().optional(),
  reason: z.string().trim().min(1).max(120).optional(),
});

// SFTP sync POST body: required nodeId + optional remotePath + recursive +
// maxDepth. `maxDepth` is bounded 1-10 to prevent pathological recursion.
export const sftpSyncBodySchema = z.object({
  nodeId: z.string().min(1),
  remotePath: z.string().optional(),
  recursive: z.boolean().optional(),
  maxDepth: z.number().int().min(1).max(10).optional(),
});

// `?wait=1` / `?wait=true` query shared by sftp-stale-inventory and
// sftp-sync. Coerces the string value to a boolean — `true` only when the
// caller explicitly asks to block.
export const sftpWaitQuerySchema = z.object({
  wait: z
    .string()
    .optional()
    .transform((value) => value === "1" || value === "true"),
});

// Direct-access POST body (and the corresponding GET query when the call
// site builds an object literal from `URLSearchParams`).
export const directAccessInputSchema = z.object({
  nodeId: z.string().min(1),
  relativePath: z.string().min(1),
});

// `?download=1` / `?download=true` query for the direct-access GET
// endpoint. Coerces the string value to a boolean.
export const directAccessDownloadQuerySchema = z.object({
  download: z
    .string()
    .optional()
    .transform((value) => value === "1" || value === "true"),
});

export type SftpOpsBody = z.infer<typeof sftpOpsBodySchema>;
export type SftpStaleInventoryBody = z.infer<typeof sftpStaleInventoryBodySchema>;
