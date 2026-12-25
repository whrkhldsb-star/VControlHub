/** Resume, append and assemble media uploads. Storage also uses the session and chunk primitives. */
import * as crypto from "node:crypto";
import { access, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";

import { prisma } from "@/lib/db";
import { logError } from "@/lib/logging";
import {
  assertUploadDiskReserve,
  chunkVersions,
  cleanupMediaUploadTempDir,
  sessionDir,
  storedChunkPath,
} from "@/lib/storage/upload-chunks";
import { toUploadSessionView } from "@/lib/storage/upload-session";
import { MediaUploadError, type MediaUploadSessionView } from "@/lib/storage/upload-types";
import { MAX_IMAGE_UPLOAD_BYTES } from "./types";

function assertSessionAcceptsChunks(row: { status: string; expiresAt: Date }): void {
  if (row.status === "COMPLETED") {
    throw new MediaUploadError("session_completed", "Session already completed, cannot append");
  }
  if (row.status === "FINALIZING") {
    throw new MediaUploadError("session_not_active", "Session is being finalized");
  }
  if (row.status === "CANCELLED" || row.status === "FAILED") {
    throw new MediaUploadError(`session_${row.status.toLowerCase()}`, `Session already ${row.status}`);
  }
  if (row.expiresAt.getTime() <= Date.now()) {
    throw new MediaUploadError("session_expired", "Session has expired");
  }
}

/** Fetch a session, scoped to the user. Returns null if not found. */
export async function getMediaUploadSession(
  sessionId: string,
  userId: string,
  teamId: string | null = null,
  allowAllCustomers = false,
): Promise<MediaUploadSessionView | null> {
  const row = await prisma.mediaUploadSession.findFirst({
    where: { id: sessionId, userId, ...(allowAllCustomers ? {} : { teamId }), teamBound: true },
  });
  if (!row) return null;
  if ((row.status === "PENDING" || row.status === "UPLOADING") && row.receivedChunks.length > 0) {
    const refs = chunkVersions(row.recoveryMetadata ?? null);
    const present: number[] = [];
    for (const idx of row.receivedChunks) {
      const ref = refs[String(idx)];
      if (!ref) continue;
      try {
        await access(storedChunkPath(row.id, idx, ref));
        present.push(idx);
      } catch {
        // Staged chunk file was lost (e.g. tmp volume wiped); force re-upload on resume.
      }
    }
    if (present.length !== row.receivedChunks.length) {
      await prisma.mediaUploadSession.updateMany({
        where: { id: row.id, status: row.status, updatedAt: row.updatedAt },
        data: { receivedChunks: present },
      }).catch(() => undefined);
      return toUploadSessionView({ ...row, receivedChunks: present });
    }
  }
  return toUploadSessionView(row);
}

/** Append a chunk. Idempotent on (sessionId, index) — re-uploading the
 *  same index overwrites. Auto-transitions PENDING → UPLOADING on first
 *  chunk. */
export async function appendMediaUploadChunk(params: {
  teamId?: string | null;
  allowAllCustomers?: boolean;
  sessionId: string;
  userId: string;
  index: number;
  size: number;
  buffer: Buffer;
}): Promise<MediaUploadSessionView> {
  const { sessionId, userId, teamId = null, allowAllCustomers = false, index, size, buffer } = params;
  if (!Number.isInteger(index) || index < 0) {
    throw new MediaUploadError("chunk_index_invalid", "index cannot be negative");
  }
  if (buffer.byteLength !== size) {
    throw new MediaUploadError(
      "chunk_size_mismatch",
      `chunk size ${buffer.byteLength} does not match declared ${size}`,
    );
  }

  const existing = await prisma.mediaUploadSession.findFirst({
    where: { id: sessionId, userId, ...(allowAllCustomers ? {} : { teamId }), teamBound: true },
  });
  if (!existing) {
    throw new MediaUploadError("session_not_found", "Upload session not found");
  }
  assertSessionAcceptsChunks(existing);
  const owner = { id: sessionId, userId, teamBound: true, teamId: existing.teamId };
  if (index >= existing.totalChunks) {
    throw new MediaUploadError(
      "chunk_index_out_of_range",
      `index ${index} exceeds totalChunks ${existing.totalChunks}`,
    );
  }

  // Enforce per-index expected length so a client cannot pad/truncate mid-file
  // chunks (declared size already matches buffer; still must match session plan).
  const totalSizeNum = Number(existing.totalSize);
  const isLastChunk = index === existing.totalChunks - 1;
  const expectedLen = isLastChunk
    ? totalSizeNum - existing.chunkSize * (existing.totalChunks - 1)
    : existing.chunkSize;
  if (size !== expectedLen) {
    throw new MediaUploadError(
      "chunk_size_unexpected",
      `chunk index ${index} expected ${expectedLen} bytes, got declared ${size}`,
    );
  }

  await mkdir(sessionDir(sessionId), { recursive: true, mode: 0o700 });
  await assertUploadDiskReserve(size);
  const ref = { version: crypto.randomUUID(), sha256: crypto.createHash("sha256").update(buffer).digest("hex") };
  const staged = storedChunkPath(sessionId, index, ref);
  await writeFile(staged, buffer, { flag: "wx", mode: 0o600 });
  let oldPath: string | undefined;
  let commitPending = false;
  try {
    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM media_upload_sessions
        WHERE id = ${sessionId} AND "userId" = ${userId} AND "teamBound" AND "teamId" IS NOT DISTINCT FROM ${owner.teamId}
        FOR UPDATE
      `;
      const snapshot = await tx.mediaUploadSession.findFirst({ where: owner });
      if (!snapshot) throw new MediaUploadError("session_not_found", "Upload session not found");
      assertSessionAcceptsChunks(snapshot);
      const refs = chunkVersions(snapshot.recoveryMetadata);
      const previous = refs[index];
      if (snapshot.receivedChunks.includes(index) && previous) oldPath = storedChunkPath(sessionId, index, previous);
      const nextReceived = Array.from(new Set([...snapshot.receivedChunks, index])).sort((a, b) => a - b);
      const updated = await tx.mediaUploadSession.updateMany({
        where: {
          ...owner,
          status: { in: ["PENDING", "UPLOADING"] },
          expiresAt: { gt: new Date() },
        },
        data: { receivedChunks: nextReceived, status: "UPLOADING", recoveryMetadata: {
          ...(snapshot.recoveryMetadata && typeof snapshot.recoveryMetadata === "object" && !Array.isArray(snapshot.recoveryMetadata) ? snapshot.recoveryMetadata : {}),
          chunkVersions: { ...refs, [index]: ref },
        } },
      });
      if (updated.count !== 1) {
        const current = await tx.mediaUploadSession.findFirst({ where: owner });
        if (!current) throw new MediaUploadError("session_not_found", "Upload session not found");
        assertSessionAcceptsChunks(current);
        throw new MediaUploadError("chunk_append_conflict", "Upload session changed; please retry");
      }
      const view = toUploadSessionView(await tx.mediaUploadSession.findUniqueOrThrow({ where: { id: sessionId } }));
      commitPending = true;
      return view;
    });
    if (oldPath) await rm(oldPath, { force: true }).catch(error => logError("upload:old-chunk-cleanup", error));
    return result;
  } catch (error) {
    // A lost COMMIT reply may still have published this reference. Session cleanup owns ambiguous versions.
    if (!commitPending) await rm(staged, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Assemble chunks into a single Buffer. Reads chunk-0..chunk-(N-1) in
 *  order. Throws if any chunk is missing. Does NOT mutate session state
 *  — caller decides when to flip to COMPLETED. */
export async function assembleMediaUploadChunks(
  sessionId: string,
  userId: string,
  options: { requireFinalizing?: boolean } = {},
): Promise<Buffer> {
  const row = await prisma.mediaUploadSession.findFirst({
    where: { id: sessionId, userId },
  });
  if (!row) {
    throw new MediaUploadError("session_not_found", "Upload session not found");
  }
  if (!(options.requireFinalizing ? row.status === "FINALIZING" : ["PENDING", "UPLOADING"].includes(row.status))) {
    throw new MediaUploadError("session_not_active", "Session is not active");
  }
  if (row.expiresAt.getTime() < Date.now()) {
    throw new MediaUploadError("session_expired", "Session has expired");
  }
  const refs = chunkVersions(row.recoveryMetadata);
  const received = new Set(row.receivedChunks);
  if (received.size !== row.totalChunks) {
    const missing: number[] = [];
    for (let i = 0; i < row.totalChunks; i++) {
      if (!received.has(i)) missing.push(i);
    }
    throw new MediaUploadError(
      "chunks_incomplete",
      `Missing ${missing.length} chunk(s): ${missing.slice(0, 5).join(",")}${missing.length > 5 ? "..." : ""}`,
    );
  }

  const totalSize = Number(row.totalSize);
  // In-memory assembly is for images only; storage uploads stream to a file
  // (assembleMediaUploadToFile) and may be far larger.
  if (!Number.isSafeInteger(totalSize) || totalSize < 0 || totalSize > MAX_IMAGE_UPLOAD_BYTES) {
    throw new MediaUploadError("total_size_too_large", "Invalid assembled upload size");
  }
  // Keep one output buffer plus the current chunk, instead of two full copies.
  const assembled = Buffer.allocUnsafe(totalSize);
  let offset = 0;
  for (let i = 0; i < row.totalChunks; i++) {
    const ref = refs[i];
    if (!ref) throw new MediaUploadError("chunks_incomplete", "Upload has missing chunks");
    const buf = await readFile(storedChunkPath(sessionId, i, ref));
    const expected = Math.min(row.chunkSize, totalSize - offset);
    if (!received.has(i) || buf.length !== expected) {
      throw new MediaUploadError("chunk_size_unexpected", `Invalid stored chunk ${i}`);
    }
    if (crypto.createHash("sha256").update(buf).digest("hex") !== ref.sha256) throw new MediaUploadError("chunk_invalid", "Chunk checksum mismatch");
    buf.copy(assembled, offset);
    offset += buf.length;
  }
  if (offset !== totalSize) {
    throw new MediaUploadError("chunk_size_mismatch", "Assembled size does not match upload session");
  }
  return assembled;
}

/** Sweep expired sessions + their temp dirs. Returns number cleaned. */
export async function sweepExpiredMediaUploadSessions(): Promise<number> {
  const now = new Date();
  const expired = await prisma.mediaUploadSession.findMany({
    where: {
      expiresAt: { lt: now },
      status: { in: ["PENDING", "UPLOADING"] },
    },
    select: { id: true },
    take: 1000, // P2: 单 sweep 过期 session 数,>1k 即异常
  });
  let cancelled = 0;
  for (const row of expired) {
    const result = await prisma.mediaUploadSession.updateMany({
      where: { id: row.id, status: { in: ["PENDING", "UPLOADING"] }, expiresAt: { lt: now } },
      data: { status: "CANCELLED" },
    });
    if (result.count === 0) continue;
    cancelled += result.count;
    await cleanupMediaUploadTempDir(row.id).catch(() => undefined);
  }
  return cancelled;
}

/** Read chunk files in a session temp dir. Test helper. */
export async function readSessionTempDir(sessionId: string): Promise<string[]> {
  try {
    return (await readdir(sessionDir(sessionId))).sort();
  } catch (err) {
    if (
      err instanceof Error &&
      "code" in err &&
      (err as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return [];
    }
    throw err;
  }
}
