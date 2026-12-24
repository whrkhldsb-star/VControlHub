/**
 * What every way an image comes into the image bed does with its bytes: an upload in one piece, a chunked upload and a
 * file published from storage. Each entry point keeps only its own part (a linked copy, the upload lease, dedup).
 */
import * as crypto from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { ValidationError } from "@/lib/errors";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { UPLOAD_DIR } from "@/lib/image-bed/constants";
import { canonicalImageMime, extractMetadata, generateThumbnail, MAX_IMAGE_PIXELS } from "@/lib/image/service";
import { logError } from "@/lib/logging";
import { MAX_IMAGE_UPLOAD_BYTES } from "@/lib/upload/types";

/**
 * Decoded with sharp before anything is kept: the MIME type and the extension a client sends must not turn arbitrary
 * bytes into content served inline, and SVG can carry script.
 */
export async function decodeImage(buffer: Buffer, locale?: Locale) {
  if (buffer.byteLength > MAX_IMAGE_UPLOAD_BYTES) throw new ValidationError(t("api.image.fileTooLarge", locale));
  let meta: Awaited<ReturnType<typeof extractMetadata>>;
  try {
    meta = await extractMetadata(buffer);
  } catch {
    throw new ValidationError(t("api.image.invalidImage", locale));
  }
  if (!meta.format || meta.format === "svg" || meta.width <= 0 || meta.height <= 0) {
    throw new ValidationError(t("api.image.invalidImage", locale));
  }
  // A small file can carry gigapixel dimensions: refused with its own sentence before the thumbnail decodes it again.
  if (meta.width * meta.height > MAX_IMAGE_PIXELS) throw new ValidationError(t("api.image.dimensionsTooLarge", locale));
  return {
    width: meta.width, height: meta.height, format: meta.format,
    // The sniffed format, never the declared type, decides what the image is served as.
    mime: canonicalImageMime(meta.format),
    checksum: crypto.createHash("sha256").update(buffer).digest("hex"),
  };
}

/** A new key under the decoded format: a PNG named .webp must not meet a variant of the same name. */
export function bedPaths(format: string) {
  const id = crypto.randomUUID();
  return { storageKey: `${id}.${format}`, originalPath: path.join(UPLOAD_DIR, `${id}.${format}`), thumbPath: path.join(UPLOAD_DIR, `${id}_thumb.webp`) };
}

/**
 * Writes the original and its thumbnail and returns what was written. The original is the record of truth; the
 * thumbnail is best-effort. When the original fails nothing stays behind.
 */
export async function writeBedFiles(paths: ReturnType<typeof bedPaths>, buffer: Buffer) {
  await mkdir(UPLOAD_DIR, { recursive: true });
  const written: string[] = [];
  const [original] = await Promise.allSettled([
    writeFile(paths.originalPath, buffer).then(() => { written.push(paths.originalPath); }),
    generateThumbnail(buffer).then(thumb => writeFile(paths.thumbPath, thumb)).then(
      () => { written.push(paths.thumbPath); },
      async (error: unknown) => {
        logError("image-bed:thumbnail-failed", error);
        await rm(paths.thumbPath, { force: true }).catch(() => undefined);
      },
    ),
  ]);
  if (original.status === "rejected") {
    await Promise.allSettled(written.map(file => rm(file, { force: true })));
    throw original.reason;
  }
  return written;
}
