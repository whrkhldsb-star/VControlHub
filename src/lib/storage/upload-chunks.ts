import * as crypto from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { uploadTmpDir } from "@/lib/runtime/work-dirs";
import { UPLOAD_DISK_RESERVE_BYTES, freeBytesOn, readStorageUploadMaxBytes } from "./upload-limits";
import { MediaUploadError } from "./upload-types";

export function sessionDir(sessionId: string): string {
  return path.join(uploadTmpDir(), sessionId);
}

function chunkPath(sessionId: string, index: number): string {
  return path.join(sessionDir(sessionId), `chunk-${index}`);
}

/** Each received chunk is stored under its own version, with its digest, in the session's chunk manifest. */
type ChunkRef = { version: string; sha256: string };
export function chunkVersions(metadata: Prisma.JsonValue | null): Record<string, ChunkRef> {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata) || !metadata.chunkVersions) return {};
  const refs = metadata.chunkVersions;
  if (typeof refs !== "object" || Array.isArray(refs)) throw new MediaUploadError("chunk_invalid", "Invalid chunk manifest");
  for (const ref of Object.values(refs)) {
    if (!ref || typeof ref !== "object" || Array.isArray(ref) || typeof ref.version !== "string" ||
      !/^[-0-9a-f]{36}$/.test(ref.version) || typeof ref.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(ref.sha256)) {
      throw new MediaUploadError("chunk_invalid", "Invalid chunk reference");
    }
  }
  return refs as Record<string, ChunkRef>;
}

export function storedChunkPath(sessionId: string, index: number, ref: ChunkRef) {
  return `${chunkPath(sessionId, index)}.${ref.version}`;
}

/**
 * Refuse a write of `bytes` to the upload temp volume that would eat into the reserve. Admission
 * (initMediaUploadSession) judges one upload against the free space of that moment: several admitted together, or a
 * disk that filled since, wrote on until the volume was full — the one the database and the logs usually share.
 */
export async function assertUploadDiskReserve(bytes: number): Promise<void> {
  const freeBytes = await freeBytesOn(uploadTmpDir());
  if (freeBytes !== null && freeBytes < bytes + outstandingAssemblyBytes + UPLOAD_DISK_RESERVE_BYTES) {
    throw new MediaUploadError(
      "insufficient_storage",
      `Not enough free disk space to continue this upload (${freeBytes} bytes free)`,
    );
  }
}

// The process has one upload temp volume. Record the claim before yielding to statfs;
// a concurrent admission includes our entire claim even while its sample is in flight.
let outstandingAssemblyBytes = 0;
export async function reserveUploadAssembly(bytes: number) {
  outstandingAssemblyBytes += bytes;
  const required = UPLOAD_DISK_RESERVE_BYTES + outstandingAssemblyBytes;
  let released = false;
  const release = () => { if (!released) { released = true; outstandingAssemblyBytes -= bytes; } };
  try {
    const free = await freeBytesOn(uploadTmpDir());
    if (free === null || free < required) throw new MediaUploadError("insufficient_storage", t("backend.downloads.relayDiskInsufficient"));
    return release;
  } catch (error) { release(); throw error; }
}

/** Storage finalizers claim ownership before streaming; no full-size Buffer. */
export async function assembleMediaUploadToFile(sessionId: string, userId: string): Promise<{ path: string; size: number; checksum: string }> {
  const row = await prisma.mediaUploadSession.findFirst({ where: { id: sessionId, userId, status: "FINALIZING" } });
  if (!row || row.status !== "FINALIZING") throw new MediaUploadError("session_not_active", "Upload finalization is not owned by this caller");
  const totalSize = Number(row.totalSize);
  if (!Number.isSafeInteger(totalSize) || totalSize < 0 || totalSize > (await readStorageUploadMaxBytes()) || !Number.isSafeInteger(row.chunkSize) || row.chunkSize < 1 || row.totalChunks !== Math.ceil(totalSize / row.chunkSize)) {
    throw new MediaUploadError("total_size_too_large", "Invalid assembled upload size");
  }
  const refs = chunkVersions(row.recoveryMetadata);
  const received = new Set(row.receivedChunks);
  // The assembled copy is as large as the upload again.
  const assembledPath = path.join(sessionDir(sessionId), `assembled-${crypto.randomUUID()}.tmp`);
  const hash = crypto.createHash("sha256");
  async function* chunks() {
    for (let index = 0; index < row!.totalChunks; index++) {
      const ref = refs[index];
      if (!received.has(index) || !ref) throw new MediaUploadError("chunks_incomplete", "Upload has missing chunks");
      const expected = Math.min(row!.chunkSize, totalSize - index * row!.chunkSize);
      let bytes = 0;
      const digest = crypto.createHash("sha256");
      for await (const chunk of createReadStream(storedChunkPath(sessionId, index, ref), { highWaterMark: 64 * 1024 })) {
        const buffer = chunk as Buffer;
        bytes += buffer.length;
        if (bytes > expected) throw new MediaUploadError("chunk_size_unexpected", `Invalid stored chunk ${index}`);
        digest.update(buffer);
        hash.update(buffer);
        yield buffer;
      }
      if (digest.digest("hex") !== ref.sha256) throw new MediaUploadError("chunk_invalid", "Chunk checksum mismatch");
      if (bytes !== expected) throw new MediaUploadError("chunk_size_unexpected", `Invalid stored chunk ${index}`);
    }
  }
  const release = await reserveUploadAssembly(totalSize);
  try {
    await pipeline(Readable.from(chunks()), createWriteStream(assembledPath, { flags: "wx", mode: 0o600 }));
    return { path: assembledPath, size: totalSize, checksum: hash.digest("hex") };
  } catch (error) {
    await rm(assembledPath, { force: true }).catch(() => undefined);
    throw error;
  } finally { release(); }
}

/** Remove a session's temp dir. Idempotent. */
export async function cleanupMediaUploadTempDir(
  sessionId: string,
): Promise<void> {
  await rm(sessionDir(sessionId), { recursive: true, force: true });
}
