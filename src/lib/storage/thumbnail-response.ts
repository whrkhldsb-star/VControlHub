import { openManagedLocalFile } from "./open-local-file";
/**
 * Thumbnails for image files on a storage node, shared by the media library
 * (`/api/media/[id]/thumbnail`) and the file browser
 * (`/api/files/[id]/thumbnail`). Callers look the item up and authorize the
 * read; this module caches, reads the source (local disk or SFTP, capped at
 * 32 MiB), resizes it with sharp and answers with a JPEG or a placeholder.
 */
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Readable } from "node:stream";
import { sftpDeadline } from "@/lib/ssh/sftp-operations";
import { SFTP_TRANSFER_IDLE_TIMEOUT_MS } from "@/lib/ssh/sftp-timeout";
import { NextResponse } from "next/server";

import { connectSsh } from "@/lib/ssh/client";
import { createLimiter } from "@/lib/concurrency/limiter";
import { createLogger } from "@/lib/logging";
import { thumbnailCacheDir } from "@/lib/runtime/work-dirs";
import {
  normalizeRemoteTargetPath,
  toClientStorageError,
} from "@/lib/storage/remote-path";
import { AppError, ValidationError } from "@/lib/errors";
import { findStorageDriverCapabilities } from "./drivers/capabilities";
import { openContainedSftpRead } from "./remote-containment";
import { resolveStorageSshCredentials, type StorageSshCredentialNode } from "@/lib/ssh/sftp-credentials";
import { apiError } from "@/lib/http/api-error";

const logger = createLogger("storage:thumbnail");

// Per-storage-node circuit breaker: when an SFTP node has timed out N times in
// a short window, short-circuit subsequent thumbnail requests so a dead remote
// host can't take the whole gallery hostage. The breaker resets on its own
// after `BREAKER_COOLDOWN_MS`, so when the host comes back, thumbnails resume.
const BREAKER_FAILURE_THRESHOLD = 1;
const BREAKER_COOLDOWN_MS = 120_000;
type BreakerState = { failures: number; openedAt: number };
const nodeBreaker = new Map<string, BreakerState>();
type ThumbnailGeneration = {
  controller: AbortController;
  waiters: number;
  result: Promise<Buffer | NextResponse>;
};
const thumbnailGenerationInFlight = new Map<string, ThumbnailGeneration>();

/**
 * Thumbnails made at once (sharp works on four threads; the rest only waited
 * with their source in memory). A folder view asks for every visible tile
 * together: forty 9 MB photos held 445 MB that way and 203 MB four at a time,
 * in the same time. On an SFTP node each tile is also its own SSH connection,
 * and sshd starts dropping connections past ten unauthenticated ones
 * (MaxStartups 10:30:100) — one drop opened the breaker below and the rest of
 * the folder showed "unavailable" for two minutes.
 */
const THUMBNAIL_GENERATION_CONCURRENCY = 4;
const withGenerationSlot = createLimiter(THUMBNAIL_GENERATION_CONCURRENCY);

function isBreakerOpen(nodeId: string): boolean {
  const state = nodeBreaker.get(nodeId);
  if (!state) return false;
  if (state.failures < BREAKER_FAILURE_THRESHOLD) return false;
  if (Date.now() - state.openedAt > BREAKER_COOLDOWN_MS) {
    nodeBreaker.delete(nodeId);
    return false;
  }
  return true;
}

function noteBreakerFailure(nodeId: string) {
  const state = nodeBreaker.get(nodeId) ?? { failures: 0, openedAt: 0 };
  state.failures += 1;
  if (state.failures >= BREAKER_FAILURE_THRESHOLD && state.openedAt === 0) {
    state.openedAt = Date.now();
  }
  nodeBreaker.set(nodeId, state);
}

function noteBreakerSuccess(nodeId: string) {
  if (nodeBreaker.has(nodeId)) nodeBreaker.delete(nodeId);
}

// Inline SVG placeholder rendered as PNG-ish data so <Image> can show a
// graceful tile when a remote node is down. Using an SVG keeps the response
// tiny (<1 KB) and avoids a sharp call when we already know we can't reach
// the source.
function placeholderResponse(
  kind: "offline" | "unsupported" = "offline",
): NextResponse {
  const palette =
    kind === "offline"
      ? {
          bg: "#1e293b",
          fg: "#64748b",
          icon: "📡",
          label: t("backend.thumbnail.unavailable"),
        }
      : { bg: "#1e293b", fg: "#64748b", icon: "📄", label: t("backend.thumbnail.noPreview") };
  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 320" width="320" height="320">
  <rect width="320" height="320" fill="${palette.bg}"/>
  <text x="160" y="160" font-size="64" text-anchor="middle" dominant-baseline="central">${palette.icon}</text>
  <text x="160" y="230" font-size="20" fill="${palette.fg}" text-anchor="middle" font-family="sans-serif">${palette.label}</text>
</svg>`;
  return new NextResponse(svg, {
    status: 200,
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Thumbnail-Placeholder": kind,
    },
  });
}

const THUMB_SIZE = 320;
// We deliberately skip video frame extraction here: extracting a still frame
// requires shipping ffmpeg into the runtime image. For the v1 thumbnail layer
// we only optimize image media, where the win is largest (galleries with many
// large originals). Video tiles fall back to a generic poster on the client.

function thumbnailKey(input: {
  id: string;
  size: number;
  updatedAt: string | Date | null | undefined;
  relativePath: string;
}): string {
  const updated = input.updatedAt
    ? typeof input.updatedAt === "string"
      ? input.updatedAt
      : input.updatedAt.toISOString()
    : "";
  const hash = createHash("sha1")
    .update(`${input.id}|${input.size}|${updated}|${input.relativePath}`)
    .digest("hex");
  return `${hash}.jpg`;
}

/** A whole JPEG: starts with SOI (FF D8) and ends with EOI (FF D9). */
function isCompleteJpeg(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[buffer.length - 2] === 0xff && buffer[buffer.length - 1] === 0xd9;
}

async function getCachedThumbnail(filePath: string): Promise<Buffer | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0) return null;
    const cached = await readFile(filePath);
    // Writes are atomic now, but a cache file cut short by an earlier version
    // (disk full) would otherwise be served as a hit until it aged out.
    if (!isCompleteJpeg(cached)) {
      await rm(filePath, { force: true }).catch(() => undefined);
      return null;
    }
    return cached;
  } catch {
    return null;
  }
}

/**
 * The ceiling the image bed applies to what it decodes (MAX_IMAGE_PIXELS in
 * lib/image/service; not imported, that module loads sharp eagerly).
 */
const MAX_THUMBNAIL_SOURCE_PIXELS = 50_000_000;

/**
 * Whether the source is a picture, and whether making the thumbnail would
 * decode more than the ceiling in memory. A baseline JPEG and a non-interlaced
 * PNG are read as a stream and shrunk on the way (72 MB and 141 MB of process
 * memory for 256 megapixels), so a large camera photo or scan keeps its
 * thumbnail. An interlaced PNG, a progressive JPEG and a GIF are decoded
 * whole: files under 1.5 MB took the process to 848 MB, 804 MB and 1.15 GB for
 * one thumbnail. Past the ceiling only the two streamed kinds are accepted.
 * Read from the header; nothing is decoded. A header sharp cannot read is the
 * file's doing (a renamed text file, a cut-off download), not the server's.
 */
async function sourceVerdict(buffer: Buffer): Promise<"decodable" | "tooLarge" | "notAPicture"> {
  const sharp = (await import("sharp")).default;
  const meta = await sharp(buffer, { failOn: "none", limitInputPixels: false }).metadata().catch(() => null);
  if (!meta?.format || !meta.width || !meta.height) return "notAPicture";
  if (meta.width * meta.height <= MAX_THUMBNAIL_SOURCE_PIXELS) return "decodable";
  const streamed = (meta.format === "jpeg" || meta.format === "png") && meta.isProgressive !== true;
  return streamed ? "decodable" : "tooLarge";
}

async function generateThumbnailFromBuffer(buffer: Buffer): Promise<Buffer> {
  const sharp = (await import("sharp")).default;
  return sharp(buffer, { failOn: "none" })
    .rotate()
    .resize({
      width: THUMB_SIZE,
      height: THUMB_SIZE,
      fit: "inside",
      withoutEnlargement: true,
    })
    .jpeg({ quality: 78, progressive: true, mozjpeg: false })
    .toBuffer();
}

// Requests for the same thumbnail share one read until the last viewer leaves.
async function runSingleFlight(
  key: string,
  signal: AbortSignal | undefined,
  generate: (signal: AbortSignal) => Promise<Buffer | NextResponse>,
) {
  if (signal?.aborted) return null;
  let flight = thumbnailGenerationInFlight.get(key);
  if (!flight) {
    const controller = new AbortController();
    const result = withGenerationSlot(() => generate(controller.signal)).finally(() => {
      if (thumbnailGenerationInFlight.get(key)?.controller === controller) thumbnailGenerationInFlight.delete(key);
    });
    flight = { controller, result, waiters: 0 };
    thumbnailGenerationInFlight.set(key, flight);
  }
  flight.waiters++;
  const cancelled = Promise.withResolvers<null>();
  const abort = () => cancelled.resolve(null);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([flight.result, cancelled.promise]);
  } finally {
    signal?.removeEventListener("abort", abort);
    flight.waiters--;
    if (!flight.waiters && thumbnailGenerationInFlight.get(key) === flight) {
      thumbnailGenerationInFlight.delete(key);
      flight.controller.abort();
    }
  }
}

class ThumbnailSourceTooLargeError extends AppError {
  constructor() {
    super({
      code: "REQUEST_ENTITY_TOO_LARGE",
      message: apiCopy("apiCopy.original.image.is.too.large.cannot.generate.thumbnail.3728da55"),
      status: 413,
    });
  }
}

const MAX_SOURCE_BYTES = 32 * 1024 * 1024;

async function readThumbnailSource(stream: Readable, progress?: () => void): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    progress?.();
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > MAX_SOURCE_BYTES) throw new ThumbnailSourceTooLargeError();
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, total);
}

/** The storage node fields a thumbnail read needs (see mediaStreamItemSelect). */
export type ThumbnailSourceNode = StorageSshCredentialNode & {
  id: string;
  driver: string;
  basePath: string;
};

/**
 * Serve the thumbnail of an image the caller has already found and
 * authorized. `relativePath` must be normalized; `id` and `updatedAt` key the
 * cache, so an edited or replaced file gets a fresh thumbnail.
 */
export async function respondWithStorageThumbnail(input: {
  id: string;
  updatedAt?: Date | string | null;
  relativePath: string;
  node: ThumbnailSourceNode;
  signal?: AbortSignal;
  /**
   * false: answer an unreachable or unsupported source with 503 instead of
   * the placeholder tile, so the caller's <img> can fall back to its own icon.
   */
  placeholder?: boolean;
}): Promise<NextResponse> {
  const unavailable = (kind: "offline" | "unsupported") =>
    input.placeholder === false
      ? apiError({ code: "INTERNAL_ERROR", message: apiCopy("apiCopy.failed.to.generate.thumbnail.06deb9b6"), status: 503 })
      : placeholderResponse(kind);
  const cacheRoot = thumbnailCacheDir();
  const cacheFile = path.join(
    cacheRoot,
    thumbnailKey({
      id: input.id,
      size: THUMB_SIZE,
      updatedAt: input.updatedAt ?? null,
      relativePath: input.relativePath,
    }),
  );

  const cached = await getCachedThumbnail(cacheFile);
  if (cached) {
    return new NextResponse(new Uint8Array(cached), {
      headers: {
        "Content-Type": "image/jpeg",
        "Content-Length": String(cached.length),
        "Cache-Control": "private, no-store",
        "X-Thumbnail-Cache": "hit",
      },
    });
  }

  const { node, id } = input;
  const capabilities = findStorageDriverCapabilities(node.driver);
  const sshBound = capabilities?.serverBinding === "ssh";

  const generate = async (signal: AbortSignal) => {
    if (signal.aborted) return unavailable("offline");
    let sourceBuffer: Buffer;
    // The breaker is about node reachability, so only a failure to connect
    // may trip it. Once the handshake succeeds the host is demonstrably
    // alive and a per-file error (missing file, not a regular file, a read
    // that blows the size cap) must not blank out every other tile on that
    // node for the whole cooldown.
    let sftpConnected = false;
    try {
      if (capabilities?.transport === "filesystem") {
        const handle = await openManagedLocalFile(
          node.basePath,
          input.relativePath,
        );
        try {
          const stats = await handle.stat();
          if (!stats.isFile()) throw new Error("Target is not a readable file");
          if (stats.size > MAX_SOURCE_BYTES) throw new ThumbnailSourceTooLargeError();
          // Opening the file can outlive the last viewer. On Node 22 a stream
          // created already aborted can emit an unhandled error after iteration.
          signal.throwIfAborted();
          sourceBuffer = await readThumbnailSource(handle.createReadStream({ autoClose: false, signal }));
        } finally {
          await handle.close();
        }
      } else if (sshBound) {
        if (isBreakerOpen(node.id)) {
          return unavailable("offline");
        }
        let normalizedRemotePath: string;
        try {
          normalizedRemotePath = normalizeRemoteTargetPath(
            node.basePath,
            input.relativePath,
          );
        } catch {
          return NextResponse.json(
            toClientStorageError(
              apiCopy("apiCopy.requested.path.exceeds.storage.node.root.directory.d786fee2"),
            ),
            { status: 400 },
          );
        }
        const credentials = (() => {
          try {
            return resolveStorageSshCredentials(node);
          } catch (e) {
            return e instanceof Error
              ? e
              : new Error(
                  "Missing remote host address or connection credentials",
                );
          }
        })();
        if (credentials instanceof Error) {
          return apiError({
            code: "VALIDATION_FAILED",
            message: credentials.message,
            status: 400,
          });
        }
        const client = await connectSsh({ ...credentials, enforceHostKeyPin: true }, signal);
        sftpConnected = true;
        noteBreakerSuccess(node.id);
        const file = await openContainedSftpRead(client, { ...credentials, signal }, node.basePath, normalizedRemotePath);
        try {
          if (file.stats.size > MAX_SOURCE_BYTES) throw new ThumbnailSourceTooLargeError();
          sourceBuffer = await sftpDeadline(
            progress => readThumbnailSource(file.read(), progress), signal, SFTP_TRANSFER_IDLE_TIMEOUT_MS,
          );
        } finally {
          file.close();
        }
      } else {
        return unavailable("unsupported");
      }
    } catch (error) {
      if (signal.aborted) return unavailable("offline");
      if (error instanceof ValidationError) return NextResponse.json(toClientStorageError(error.message), { status: 400 });
      if (error instanceof ThumbnailSourceTooLargeError) return apiError(error);
      // Only an unreachable node trips the circuit breaker — the next
      // gallery render won't try it again until the cooldown elapses.
      if (sshBound && !sftpConnected) {
        noteBreakerFailure(node.id);
      }
      logger.error("thumbnail read source failed", error, {
        id,
        nodeId: node.id,
      });
      // Return a tiny inline placeholder image instead of an error so the
      // gallery shows a graceful "unavailable" tile instead of broken-image
      // icons or hung requests.
      return unavailable("offline");
    }

    const verdict = await sourceVerdict(sourceBuffer);
    if (verdict === "notAPicture") {
      return apiError({ code: "UNSUPPORTED_MEDIA_TYPE", message: apiCopy("apiCopy.thumbnail.notAPicture"), status: 415 });
    }
    if (verdict === "tooLarge") return apiError(new ThumbnailSourceTooLargeError());
    let thumbnail: Buffer;
    try {
      thumbnail = await generateThumbnailFromBuffer(sourceBuffer);
    } catch (error) {
      logger.error("thumbnail generate failed", error, { id });
      return apiError({
        code: "INTERNAL_ERROR",
        message: apiCopy("apiCopy.failed.to.generate.thumbnail.06deb9b6"),
        status: 500,
      });
    }

    // Write aside, then rename into place: a partial write (disk full)
    // straight into the cache name was served as a "hit" from then on.
    const partial = `${cacheFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await mkdir(cacheRoot, { recursive: true });
      await writeFile(partial, thumbnail);
      await rename(partial, cacheFile);
    } catch (error) {
      await rm(partial, { force: true }).catch(() => undefined);
      logger.warn("thumbnail cache write failed", {
        error,
        id,
        cacheFile,
      });
    }
    return thumbnail;
  };

  // Known unreachable: answer now instead of waiting for a turn to find out.
  if (sshBound && isBreakerOpen(node.id)) return unavailable("offline");

  const thumbnail = await runSingleFlight(cacheFile, input.signal, generate);
  if (!thumbnail) return unavailable("offline");
  // Each concurrent caller needs its own readable response body.
  if (thumbnail instanceof NextResponse) {
    return new NextResponse(thumbnail.clone().body, { status: thumbnail.status, headers: thumbnail.headers });
  }

  return new NextResponse(new Uint8Array(thumbnail), {
    headers: {
      "Content-Type": "image/jpeg",
      "Content-Length": String(thumbnail.length),
      "Cache-Control": "private, no-store",
      "X-Thumbnail-Cache": "miss",
    },
  });
}
