/**
 * Media resumable upload — zod schemas.
 *
 * Validation lives here (not in the route handler) so the service layer
 * can re-use the same shape for any direct programmatic call.
 */
import { z } from "zod";

import { formatBytes } from "@/lib/format/bytes";
import { apiCopy } from "@/lib/i18n/api-copy";
import {
  normalizeStorageRelativePath,
  normalizeStorageTargetDirectory,
} from "@/lib/storage/path-utils";

import {
  ALLOWED_MIME_PREFIXES,
  MAX_CHUNK_SIZE,
  MAX_IMAGE_UPLOAD_BYTES,
  MIN_CHUNK_SIZE,
  STORAGE_ALLOWED_MIME_PATTERN,
} from "./types";
import { getStorageUploadMaxBytes } from "./limits";

/** Media init stores a target *directory* (filename is joined later). */
const mediaRelativePathSchema = z
  .string()
  .max(2000, "relativePath cannot exceed 2000 characters")
  .transform((value, ctx) => {
    const normalized = normalizeStorageTargetDirectory(value);
    if (!normalized.ok) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: normalized.reason });
      return z.NEVER;
    }
    return normalized.path;
  });

/** Storage init stores the full relative file path (including filename). */
const storageRelativePathSchema = z
  .string()
  .min(1, "relativePath is required")
  .max(2000, "relativePath cannot exceed 2000 characters")
  .transform((value, ctx) => {
    const normalized = normalizeStorageRelativePath(value);
    if (!normalized.ok) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: normalized.reason });
      return z.NEVER;
    }
    return normalized.path;
  });

const allowedMimePrefixSchema = z
  .string()
  .min(1, "mimeType is required")
  .max(128)
  .refine(
    (m) => ALLOWED_MIME_PREFIXES.some((p) => m.startsWith(p)),
    { message: "Only image/* MIME types are supported" },
  )
  .refine((m) => m.toLowerCase() !== "image/svg+xml" && m.toLowerCase() !== "image/svg", {
    message: "SVG uploads are not allowed",
  });

const storageMimeSchema = z
  .string()
  .min(1, "mimeType is required")
  .max(128)
  .refine(
    (m) => STORAGE_ALLOWED_MIME_PATTERN.test(m),
    { message: "mimeType must be a valid type/subtype" },
  );

const filenameSchema = z
  .string()
  .min(1, "filename is required")
  .max(256, "filename cannot exceed 256 characters")
  .refine((f) => !f.includes("/") && !f.includes("\\"), {
    message: "filename must not contain path separators",
  });

/**
 * The image bed serves its files as images on public pages, so SVG (which can
 * carry script) stays out of it. The file manager keeps any file: it serves
 * stored files sandboxed (CSP sandbox + nosniff), and WebDAV, SFTP and
 * downloads already stored SVG — only the web upload refused it.
 */
const mediaFilenameSchema = filenameSchema.refine((f) => !/\.svgz?$/i.test(f), { message: "SVG uploads are not allowed" });

const baseTotalSizeSchema = z
  .number()
  .int("totalSize must be an integer")
  .min(1, "totalSize must be at least 1");

const mediaTotalSizeSchema = baseTotalSizeSchema.max(
  MAX_IMAGE_UPLOAD_BYTES,
  "An image may be at most 20 MB",
);

const storageTotalSizeSchema = baseTotalSizeSchema.superRefine((value, ctx) => {
  const max = getStorageUploadMaxBytes();
  if (value > max) ctx.addIssue({ code: "custom", message: apiCopy("apiCopy.upload.file.tooLarge", { v0: formatBytes(max) }) });
});

const chunkSizeSchema = z
  .number()
  .int("chunkSize must be an integer")
  .min(MIN_CHUNK_SIZE, "chunkSize must be at least 64 KB")
  .max(MAX_CHUNK_SIZE, "chunkSize must be at most 20 MB")
  .optional();

/** Body for POST /api/images/upload/init. */
export const initMediaUploadSchema = z.object({
  filename: mediaFilenameSchema,
  mimeType: allowedMimePrefixSchema,
  totalSize: mediaTotalSizeSchema,
  chunkSize: chunkSizeSchema,
  storageNodeId: z.string().min(1).max(64).optional(),
  /** Optional target directory; rejects absolute paths, `..`, and illegal segments. */
  relativePath: mediaRelativePathSchema.optional(),
});

/** Body for POST /api/storage/upload/init — ordinary file manager uploads. */
export const initStorageUploadSchema = z.object({
  filename: filenameSchema,
  mimeType: storageMimeSchema,
  totalSize: storageTotalSizeSchema,
  chunkSize: chunkSizeSchema,
  storageNodeId: z.string().min(1).max(64),
  /** Full relative path of the target file (including filename). */
  relativePath: storageRelativePathSchema,
});

/** Per-chunk metadata (sent in query or body, depending on route shape).
 *  `z.coerce.number()` because the route parses query params as strings
 *  (`withApiRoute`'s querySchema paths route through URLSearchParams). */
export const appendMediaChunkSchema = z.object({
  /** Zero-based index of the chunk within the file. */
  index: z.coerce
    .number()
    .int("chunk.index must be an integer")
    .min(0, "chunk.index cannot be negative"),
  /** Total size of THIS chunk in bytes. Used to verify the upload
   *  matches the expected chunk size. */
  size: z.coerce
    .number()
    .int("chunk.size must be an integer")
    .min(1, "chunk.size must be at least 1")
    .max(MAX_CHUNK_SIZE, "chunk.size must be at most 20 MB"),
});

